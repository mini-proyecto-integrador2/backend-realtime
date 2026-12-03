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

export function registrarWebRTC(io: Server, socket: Socket) {
  const d = datosDe(socket)

  // El cliente pide los servidores STUN/TURN para crear sus RTCPeerConnection.
  socket.on('rtc:config', (_c: unknown, responder?: Respuesta) => {
    if (typeof responder === 'function') responder({ ok: true, iceServers: servidoresIce() })
  })
}
