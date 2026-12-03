import type { Server, Socket } from 'socket.io'
import type { Autor } from './datos'

// TS-03: señalización de WebRTC. El video y el audio viajan directo entre los navegadores (P2P, malla);
// este servidor solo retransmite las ofertas, respuestas y candidatos ICE entre los participantes de una sala.

const MAX_SDP = 20_000 // caracteres
const MAX_CANDIDATO = 2_000 // caracteres
const MAX_PARTICIPANTES = Number(process.env.RTC_MAX_PARTICIPANTES ?? 6)

type Respuesta = (datos: { ok: boolean; [clave: string]: unknown }) => void

interface DatosLlamada {
  usuario: Autor
  salaId?: string
  enLlamada?: boolean
  camara?: boolean
  microfono?: boolean
}

interface ServidorIce {
  urls: string | string[]
  username?: string
  credential?: string
}

const error = (code: string, message: string) => ({ ok: false, error: { code, message } })
const canal = (salaId: string) => `sala:${salaId}`
const datosDe = (s: { data: unknown }) => s.data as DatosLlamada

// Servidores STUN/TURN desde variables de entorno (nunca en el repositorio).
//   STUN_URLS=stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302
//   TURN_URLS=turn:host:3478,turns:host:5349   TURN_USERNAME=...   TURN_CREDENTIAL=...
export function servidoresIce(): ServidorIce[] {
  const lista = (v?: string) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  const stun = lista(process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302')
  const turn = lista(process.env.TURN_URLS)
  const servidores: ServidorIce[] = []
  if (stun.length) servidores.push({ urls: stun })
  if (turn.length && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    servidores.push({ urls: turn, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL })
  }
  return servidores
}

async function enLaLlamada(io: Server, salaId: string) {
  const sockets = await io.in(canal(salaId)).fetchSockets()
  return sockets.filter((s) => datosDe(s).enLlamada)
}

const resumen = (s: { id: string; data: unknown }) => {
  const d = datosDe(s)
  return { id: s.id, usuario: d.usuario, camara: !!d.camara, microfono: !!d.microfono }
}

// Cierra la participación de este socket en la llamada y avisa a los demás para que cierren su conexión con él.
export function salirDeLlamada(io: Server, socket: Socket) {
  const d = datosDe(socket)
  if (!d.enLlamada) return
  d.enLlamada = false
  if (d.salaId) io.to(canal(d.salaId)).except(socket.id).emit('rtc:salio', { id: socket.id, usuario: d.usuario })
}

export function registrarWebRTC(io: Server, socket: Socket) {
  const d = datosDe(socket)

  // El cliente pide los servidores STUN/TURN para crear sus RTCPeerConnection.
  socket.on('rtc:config', (_c: unknown, responder?: Respuesta) => {
    if (typeof responder === 'function') responder({ ok: true, iceServers: servidoresIce() })
  })

  // Entrar a la videollamada de la sala actual. Devuelve a quienes ya están: quien entra les envía la oferta.
  socket.on('rtc:unirse', async (cuerpo: { camara?: boolean; microfono?: boolean }, responder?: Respuesta) => {
    const ok = typeof responder === 'function' ? responder : () => {}
    if (!d.salaId) return ok(error('NOT_IN_ROOM', 'Primero entra a una sala.'))
    try {
      const presentes = await enLaLlamada(io, d.salaId)
      if (!d.enLlamada && presentes.length >= MAX_PARTICIPANTES) {
        return ok(error('CALL_FULL', `La videollamada admite hasta ${MAX_PARTICIPANTES} personas.`))
      }
      d.camara = !!cuerpo?.camara
      d.microfono = !!cuerpo?.microfono
      d.enLlamada = true
      const otros = presentes.filter((s) => s.id !== socket.id).map(resumen)
      ok({ ok: true, yo: socket.id, participantes: otros })
      socket.to(canal(d.salaId)).emit('rtc:entro', resumen(socket))
    } catch (e) {
      console.error('Error al entrar a la videollamada:', e)
      ok(error('UNAVAILABLE', 'No pudimos entrar a la videollamada. Intenta de nuevo.'))
    }
  })

  socket.on('rtc:salir', (_c: unknown, responder?: Respuesta) => {
    salirDeLlamada(io, socket)
    if (typeof responder === 'function') responder({ ok: true })
  })

  // Cámara y micrófono encendidos/apagados, para que los demás lo muestren en el recuadro.
  socket.on('rtc:estado', (cuerpo: { camara?: boolean; microfono?: boolean }, responder?: Respuesta) => {
    const ok = typeof responder === 'function' ? responder : () => {}
    if (!d.enLlamada || !d.salaId) return ok(error('NOT_IN_CALL', 'Primero entra a la videollamada.'))
    d.camara = !!cuerpo?.camara
    d.microfono = !!cuerpo?.microfono
    socket.to(canal(d.salaId)).emit('rtc:estado', { id: socket.id, camara: d.camara, microfono: d.microfono })
    ok({ ok: true })
  })

  // Retransmite un mensaje de señalización al destinatario, solo si ambos están en la misma llamada.
  const retransmitir = (evento: 'rtc:oferta' | 'rtc:respuesta' | 'rtc:candidato', campo: 'sdp' | 'candidato') => {
    socket.on(evento, (cuerpo: { para?: string; [k: string]: unknown }, responder?: Respuesta) => {
      const ok = typeof responder === 'function' ? responder : () => {}
      if (!d.enLlamada || !d.salaId) return ok(error('NOT_IN_CALL', 'Primero entra a la videollamada.'))
      const para = String(cuerpo?.para ?? '')
      const destino = io.sockets.sockets.get(para)
      const dd = destino && datosDe(destino)
      if (!destino || !dd || dd.salaId !== d.salaId || !dd.enLlamada || destino.id === socket.id) {
        return ok(error('PEER_NOT_FOUND', 'Esa persona ya no está en la videollamada.'))
      }
      const carga = cuerpo[campo]
      const limite = campo === 'sdp' ? MAX_SDP : MAX_CANDIDATO
      if (!carga || typeof carga !== 'object' || JSON.stringify(carga).length > limite) {
        return ok(error('VALIDATION_ERROR', 'Los datos de conexión no son válidos.'))
      }
      destino.emit(evento, { de: socket.id, usuario: d.usuario, [campo]: carga })
      ok({ ok: true })
    })
  }
  retransmitir('rtc:oferta', 'sdp')
  retransmitir('rtc:respuesta', 'sdp')
  retransmitir('rtc:candidato', 'candidato')
}
