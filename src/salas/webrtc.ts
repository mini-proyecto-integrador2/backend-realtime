import type { Server, Socket } from 'socket.io'
import type { Autor } from './datos'

// Sprint 6: aviso para cuando alguien entra o sale de la llamada (eventos.ts lo usa para reenviar la presencia del salón).
// Se registra desde afuera para no importar eventos.ts aquí (evita el ciclo y deja probar este archivo solo).
let alCambiarLlamada: (io: Server, salaId: string) => void = () => {}
export function cuandoCambieLaLlamada(fn: (io: Server, salaId: string) => void) {
  alCambiarLlamada = fn
}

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
  pantalla?: boolean // US-14: está compartiendo pantalla
}

interface ServidorIce {
  urls: string | string[]
  username?: string
  credential?: string
}

const error = (code: string, message: string) => ({ ok: false, error: { code, message } })
const canal = (salaId: string) => `sala:${salaId}`
const datosDe = (s: { data: unknown }) => s.data as DatosLlamada

// US-14: quién está presentando en cada sala (salaId → socket.id). Se revisa y se cambia en el mismo paso,
// así dos personas que pulsan «Compartir pantalla» al mismo tiempo no pueden quedar presentando las dos.
const presentadores = new Map<string, string>()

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
  return { id: s.id, usuario: d.usuario, camara: !!d.camara, microfono: !!d.microfono, pantalla: !!d.pantalla }
}

// La sala se eliminó: nadie queda presentando en ella.
export function olvidarPresentador(salaId: string) {
  presentadores.delete(salaId)
}

// Cierra la participación de este socket en la llamada y avisa a los demás para que cierren su conexión con él.
export function salirDeLlamada(io: Server, socket: Socket) {
  const d = datosDe(socket)
  if (!d.enLlamada) return
  d.enLlamada = false
  if (d.salaId && d.pantalla) {
    // US-14: si quien sale estaba presentando, la presentación termina para todos.
    if (presentadores.get(d.salaId) === socket.id) presentadores.delete(d.salaId)
    io.to(canal(d.salaId)).except(socket.id).emit('rtc:pantalla', { id: socket.id, usuario: d.usuario, activa: false })
  }
  d.pantalla = false
  if (d.salaId) {
    io.to(canal(d.salaId)).except(socket.id).emit('rtc:salio', { id: socket.id, usuario: d.usuario })
    alCambiarLlamada(io, d.salaId) // Sprint 6: el salón ve cuántos quedan en la llamada
  }
}

export function registrarWebRTC(io: Server, socket: Socket) {
  const d = datosDe(socket)

  socket.on('rtc:config', (_c: unknown, responder?: Respuesta) => {
    if (typeof responder !== 'function') return
    if (!d.salaId) return responder(error('NOT_IN_ROOM', 'Primero entra a una sala.'))
    responder({ ok: true, iceServers: servidoresIce() })
  })

  // Entrar a la videollamada de la sala actual. Devuelve a quienes ya están: quien entra les envía la oferta.
  socket.on('rtc:unirse', async (cuerpo: { camara?: boolean; microfono?: boolean }, responder?: Respuesta) => {
    const ok = typeof responder === 'function' ? responder : () => {}
    if (!d.salaId) return ok(error('NOT_IN_ROOM', 'Primero entra a una sala.'))
      if (d.enLlamada) return ok(error('ALREADY_IN_CALL', 'Ya estás en la videollamada.'))
    try {
      const presentes = await enLaLlamada(io, d.salaId)
      if (!d.enLlamada && presentes.length >= MAX_PARTICIPANTES) {
        return ok(error('CALL_FULL', `La videollamada admite hasta ${MAX_PARTICIPANTES} personas.`))
      }
      d.camara = !!cuerpo?.camara
      d.microfono = !!cuerpo?.microfono
      d.pantalla = false
      d.enLlamada = true
      // US-13 y US-14: quien entra tarde recibe el estado completo de cada participante
      // (cámara, micrófono y quién está presentando) para pintar los íconos desde el inicio.
      const otros = presentes.filter((s) => s.id !== socket.id).map(resumen)
      const presentador = otros.find((p) => p.pantalla)
      ok({ ok: true, yo: socket.id, participantes: otros, presentando: presentador?.id ?? null })
      socket.to(canal(d.salaId)).emit('rtc:entro', resumen(socket))
      alCambiarLlamada(io, d.salaId) // Sprint 6: el salón ve que alguien entró a la llamada
    } catch (e) {
      console.error('Error al entrar a la videollamada:', e)
      ok(error('UNAVAILABLE', 'No pudimos entrar a la videollamada. Intenta de nuevo.'))
    }
  })

  socket.on('rtc:salir', (_c: unknown, responder?: Respuesta) => {
    salirDeLlamada(io, socket)
    if (typeof responder === 'function') responder({ ok: true })
  })

  // US-13: cámara y micrófono encendidos/apagados, para que los demás muestren el ícono tachado.
  // Se puede enviar solo lo que cambió ({ microfono: false }); lo que no venga se conserva.
  socket.on('rtc:estado', (cuerpo: { camara?: unknown; microfono?: unknown }, responder?: Respuesta) => {
    const ok = typeof responder === 'function' ? responder : () => {}
    if (!d.enLlamada || !d.salaId) return ok(error('NOT_IN_CALL', 'Primero entra a la videollamada.'))
    const { camara, microfono } = cuerpo ?? {}
    const valido = (v: unknown) => v === undefined || typeof v === 'boolean'
    if (!valido(camara) || !valido(microfono) || (camara === undefined && microfono === undefined)) {
      return ok(error('VALIDATION_ERROR', 'Envía camara y/o microfono como true o false.'))
    }
    if (camara !== undefined) d.camara = camara as boolean
    if (microfono !== undefined) d.microfono = microfono as boolean
    const estado = { id: socket.id, camara: !!d.camara, microfono: !!d.microfono }
    socket.to(canal(d.salaId)).emit('rtc:estado', estado)
    ok({ ok: true, ...estado })
  })

  // US-14: empezar o dejar de compartir pantalla. Solo una persona presenta a la vez.
  // El video de la pantalla reemplaza al de la cámara en la misma conexión (replaceTrack en el cliente),
  // así que no hay que volver a negociar: el servidor solo avisa quién está presentando.
  socket.on('rtc:pantalla', (cuerpo: { activa?: unknown }, responder?: Respuesta) => {
    const ok = typeof responder === 'function' ? responder : () => {}
    if (!d.enLlamada || !d.salaId) return ok(error('NOT_IN_CALL', 'Primero entra a la videollamada.'))
    if (typeof cuerpo?.activa !== 'boolean') return ok(error('VALIDATION_ERROR', 'Envía activa como true o false.'))
    const activa = cuerpo.activa
    const actual = presentadores.get(d.salaId)
    if (activa && actual && actual !== socket.id) {
      const otro = io.sockets.sockets.get(actual)
      const nombre = (otro && datosDe(otro).usuario?.username) || 'Otra persona'
      return ok(error('SCREEN_IN_USE', `${nombre} ya está presentando. Espera a que termine.`))
    }
    if (!!d.pantalla === activa) return ok({ ok: true, activa }) // sin cambios (por ejemplo, doble clic)
    if (activa) presentadores.set(d.salaId, socket.id)
    else if (actual === socket.id) presentadores.delete(d.salaId)
    d.pantalla = activa
    socket.to(canal(d.salaId)).emit('rtc:pantalla', { id: socket.id, usuario: d.usuario, activa })
    ok({ ok: true, activa })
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
