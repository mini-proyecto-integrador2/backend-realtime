// Prueba de la señalización WebRTC (TS-03) sin Firebase: levanta un servidor local con la misma lógica
// y conecta 4 clientes. Uso:  npx tsx scripts/probar-webrtc.ts
import http from 'node:http'
import { Server } from 'socket.io'
import { io as cliente, type Socket } from 'socket.io-client'
import { registrarWebRTC } from '../src/salas/webrtc'

process.env.TURN_URLS = 'turn:turn.ejemplo.com:3478'
process.env.TURN_USERNAME = 'usuario'
process.env.TURN_CREDENTIAL = 'clave'

const servidor = http.createServer()
const io = new Server(servidor)
io.use((socket, next) => {
  const uid = String(socket.handshake.auth.uid)
  socket.data.usuario = { uid, username: uid }
  next()
})
io.on('connection', (socket) => {
  // Versión mínima de sala:unirse (la real valida contra Firestore).
  socket.on('sala:unirse', async (c: { salaId: string }, r: (x: unknown) => void) => {
    await socket.join(`sala:${c.salaId}`)
    socket.data.salaId = c.salaId
    r({ ok: true })
  })
  registrarWebRTC(io, socket)
})

let fallos = 0
const prueba = (nombre: string, ok: boolean) => {
  console.log(`${ok ? 'OK   ' : 'FALLA'} ${nombre}`)
  if (!ok) fallos++
}
const emitir = (s: Socket, ev: string, datos?: unknown): Promise<any> => new Promise((res) => s.emit(ev, datos, res))
const esperar = (s: Socket, ev: string, ms = 1500): Promise<any> =>
  new Promise((res) => {
    const t = setTimeout(() => res(null), ms)
    s.once(ev, (d) => { clearTimeout(t); res(d) })
  })
const conectar = (uid: string, puerto: number): Promise<Socket> =>
  new Promise((res) => {
    const s = cliente(`http://localhost:${puerto}`, { auth: { uid }, transports: ['websocket'] })
    s.on('connect', () => res(s))
  })

servidor.listen(0, async () => {
  const puerto = (servidor.address() as { port: number }).port
  const [a, b, c, d] = await Promise.all(['ana', 'beto', 'carla', 'dani'].map((u) => conectar(u, puerto)))
  const extra = await conectar('eva', puerto)
  for (const s of [a, b, c, d, extra]) await emitir(s, 'sala:unirse', { salaId: 'ABC-1234' })

  const cfg = await emitir(a, 'rtc:config')
  prueba('rtc:config devuelve STUN y TURN', cfg.iceServers.length === 2 && cfg.iceServers[1].username === 'usuario')

  const sinLlamada = await emitir(a, 'rtc:oferta', { para: b.id, sdp: { type: 'offer', sdp: 'x' } })
  prueba('sin entrar a la llamada se rechaza la oferta (NOT_IN_CALL)', sinLlamada.error?.code === 'NOT_IN_CALL')

  const ra = await emitir(a, 'rtc:unirse', { camara: true, microfono: true })
  prueba('Ana entra primero y no ve a nadie', ra.ok && ra.participantes.length === 0)

  const eBeto = esperar(a, 'rtc:entro')
  const rb = await emitir(b, 'rtc:unirse', { camara: true, microfono: false })
  const entro = await eBeto
  prueba('Beto ve a Ana y Ana recibe rtc:entro', rb.participantes.length === 1 && entro?.usuario.username === 'beto' && entro.microfono === false)

  const rc = await emitir(c, 'rtc:unirse', { camara: false, microfono: true })
  const rd = await emitir(d, 'rtc:unirse', { camara: true, microfono: true })
  prueba('Carla ve 2 y Dani ve 3 (4 participantes)', rc.participantes.length === 2 && rd.participantes.length === 3)

  // Oferta de Dani (el último en entrar) a Ana; Ana responde y se intercambian candidatos.
  const pOferta = esperar(a, 'rtc:oferta')
  await emitir(d, 'rtc:oferta', { para: a.id, sdp: { type: 'offer', sdp: 'v=0...' } })
  const oferta = await pOferta
  prueba('Ana recibe la oferta de Dani con su identidad', oferta?.de === d.id && oferta.usuario.username === 'dani')
  const pResp = esperar(d, 'rtc:respuesta')
  await emitir(a, 'rtc:respuesta', { para: d.id, sdp: { type: 'answer', sdp: 'v=0...' } })
  prueba('Dani recibe la respuesta de Ana', (await pResp)?.de === a.id)
  const pCand = esperar(a, 'rtc:candidato')
  await emitir(d, 'rtc:candidato', { para: a.id, candidato: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5000 typ host', sdpMid: '0' } })
  prueba('Ana recibe el candidato ICE de Dani', (await pCand)?.candidato?.sdpMid === '0')

  const noLlegaB = esperar(b, 'rtc:oferta', 400)
  await emitir(d, 'rtc:oferta', { para: a.id, sdp: { type: 'offer', sdp: 'otra' } })
  prueba('la oferta solo llega al destinatario', (await noLlegaB) === null)

  const malo = await emitir(d, 'rtc:oferta', { para: 'no-existe', sdp: { type: 'offer', sdp: 'x' } })
  prueba('destinatario inexistente (PEER_NOT_FOUND)', malo.error?.code === 'PEER_NOT_FOUND')
  const grande = await emitir(d, 'rtc:oferta', { para: a.id, sdp: { type: 'offer', sdp: 'x'.repeat(30000) } })
  prueba('SDP demasiado grande se rechaza (VALIDATION_ERROR)', grande.error?.code === 'VALIDATION_ERROR')

  const pEstado = esperar(a, 'rtc:estado')
  await emitir(b, 'rtc:estado', { camara: false, microfono: false })
  const est = await pEstado
  prueba('cambio de cámara/micrófono llega a los demás', est?.id === b.id && est.camara === false && est.microfono === false)

  const pSalio = esperar(a, 'rtc:salio')
  c.disconnect()
  const salio = await pSalio
  prueba('al desconectarse Carla, los demás reciben rtc:salio', salio?.id === c.id)

  const pSalio2 = esperar(a, 'rtc:salio')
  await emitir(d, 'rtc:salir')
  prueba('rtc:salir avisa a los demás', (await pSalio2)?.id === d.id)

  const tarde = await emitir(extra, 'rtc:unirse', {})
  const eNuevo = await emitir(a, 'rtc:oferta', { para: d.id, sdp: { type: 'offer', sdp: 'x' } })
  prueba('quien salió ya no recibe señales', eNuevo.error?.code === 'PEER_NOT_FOUND' && tarde.ok)

  for (const s of [a, b, d, extra]) s.disconnect()
  servidor.close()
  console.log(fallos ? `\n${fallos} prueba(s) fallaron` : '\nTodas las pruebas pasaron')
  process.exit(fallos ? 1 : 0)
})
