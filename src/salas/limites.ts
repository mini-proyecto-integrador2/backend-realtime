import type { Socket } from 'socket.io'

// Ventana deslizante: se guardan las marcas de tiempo recientes y se descartan las que ya salieron de la ventana.
type Regla = { max: number; ventanaMs: number }

const GENERAL: Regla = { max: 300, ventanaMs: 10_000 } // holgado: la señalización de video envía muchos candidatos seguidos
const POR_EVENTO: Record<string, Regla> = {
  'chat:mensaje': { max: 8, ventanaMs: 10_000 },
}
const MENSAJE = 'Estás enviando demasiado rápido. Espera unos segundos e inténtalo de nuevo.'

function excede(marcas: number[], regla: Regla, ahora: number): boolean {
  while (marcas.length && ahora - marcas[0] > regla.ventanaMs) marcas.shift()
  if (marcas.length >= regla.max) return true
  marcas.push(ahora)
  return false
}

// Un contador por conexión: limita todos los eventos y, aparte, los de chat.
// Si se excede, el evento se descarta y quien lo envió recibe un error claro (RATE_LIMITED); no se desconecta.
export function limitarEventos(socket: Socket) {
  const general: number[] = []
  const porEvento = new Map<string, number[]>()

  socket.use((paquete, next) => {
    const [evento, ...args] = paquete
    const ahora = Date.now()
    let rechazado = excede(general, GENERAL, ahora)
    const regla = POR_EVENTO[evento]
    if (!rechazado && regla) {
      const marcas = porEvento.get(evento) ?? []
      porEvento.set(evento, marcas)
      rechazado = excede(marcas, regla, ahora)
    }
    if (!rechazado) return next()
    const respuesta = args[args.length - 1]
    if (typeof respuesta === 'function') {
      respuesta({ ok: false, error: { code: 'RATE_LIMITED', message: MENSAJE } })
    }
  })
}