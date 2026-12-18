import 'dotenv/config'
import http from 'node:http'
import express from 'express'
import cors from 'cors'
import { Server } from 'socket.io'
import { exigirToken, registrarEventos } from './salas/eventos'
import { limitarEventos } from './salas/limites'

const PUERTO = Number(process.env.PORT ?? 4000)

// Orígenes permitidos (frontend en Vercel y local), separados por comas.
const origenes = (process.env.CORS_ORIGINS ?? 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)

const app = express()
app.disable('x-powered-by')
app.use(cors({ origin: origenes }))

// Comprobación de que el servicio está vivo (la usa Render y QA).
app.get('/health', (_req, res) => {
  res.json({ estado: 'ok', servicio: 'backend-realtime', hora: new Date().toISOString() })
})

const servidor = http.createServer(app)
// Paquetes de hasta 100 KB (una oferta SDP ocupa unos 10 KB): evita que alguien sature la memoria.
const io = new Server(servidor, { cors: { origin: origenes }, maxHttpBufferSize: 100_000 })

// TS-02: toda conexión debe traer el ID token de Firebase en el handshake.
exigirToken(io)

io.on('connection', (socket) => {
  limitarEventos(socket)
  console.log(`Cliente conectado: ${socket.id} (${socket.data.usuario?.username})`)

  // Evento de prueba de la base técnica: el cliente envía «ping-base» y recibe la hora del servidor.
  socket.on('ping-base', (respuesta?: (datos: { ok: boolean; hora: string }) => void) => {
    if (typeof respuesta === 'function') respuesta({ ok: true, hora: new Date().toISOString() })
  })

  registrarEventos(io, socket)

  socket.on('disconnect', (motivo) => {
    console.log(`Cliente desconectado: ${socket.id} (${motivo})`)
  })
})

// Estabilidad: un error inesperado se registra y el servidor sigue atendiendo, para que no se caiga en medio de la demo.
process.on('unhandledRejection', (motivo) => console.error('Promesa rechazada sin manejar:', motivo))
process.on('uncaughtException', (e) => console.error('Error no capturado:', e))

servidor.listen(PUERTO, () => {
  console.log(`backend-realtime escuchando en el puerto ${PUERTO}`)
})
