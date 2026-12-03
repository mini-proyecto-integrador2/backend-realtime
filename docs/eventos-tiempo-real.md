# Eventos de tiempo real (backend-realtime)

Servidor Socket.IO del Salón de Estudio. URL de producción: https://salon-estudio-realtime.onrender.com

## Conexión

```js
import { io } from "socket.io-client";
const socket = io(URL, { auth: { token: idTokenDeFirebase } });
```

- `token` es el ID token de Firebase del usuario (`getIdToken()`).
- Sin token válido la conexión se rechaza: el cliente recibe `connect_error` con el mensaje `UNAUTHORIZED`. Si el usuario no completó su perfil, el mensaje es `PROFILE_NOT_FOUND`.
- Los eventos con confirmación (ack) se envían con un callback: `socket.emit("evento", datos, (respuesta) => { ... })`.
- Formato de error en un ack: `{ ok: false, error: { code, message } }`.
- Render gratuito se duerme: la primera conexión puede tardar hasta un minuto.

## Tipos

| Tipo | Forma |
|---|---|
| Autor / participante | `{ uid, username }` |
| Sala | `{ id, nombre, anfitrion: Autor, creada }`. No incluye la lista de miembros. |
| Mensaje | `{ id, salaId, autor: Autor, texto, enviado }`. `enviado` es una fecha ISO. |

## Eventos que envía el cliente

| Evento | Datos | Respuesta (ack) | Errores |
|---|---|---|---|
| `sala:unirse` | `{ salaId }` | `{ ok: true, sala, esAnfitrion, participantes }` | `ROOM_NOT_FOUND`, `UNAVAILABLE` |
| `sala:salir` | ninguno | `{ ok: true }` | |
| `chat:mensaje` | `{ texto }` | `{ ok: true, mensaje }` | `NOT_IN_ROOM`, `VALIDATION_ERROR`, `UNAVAILABLE` |
| `sala:actualizada` | `{ salaId }` | `{ ok: true, sala }` | `NOT_IN_ROOM`, `ROOM_NOT_FOUND`, `UNAVAILABLE` |
| `sala:eliminada` | `{ salaId }` | `{ ok: true }` | `NOT_IN_ROOM`, `ROOM_STILL_EXISTS`, `UNAVAILABLE` |

Reglas:
- `salaId` se recorta y se pasa a mayúsculas. Si el cliente ya estaba en otra sala, sale de ella al unirse.
- `chat:mensaje`: el texto se recorta, no puede estar vacío y tiene un máximo de 500 caracteres.
- `sala:actualizada` y `sala:eliminada` solo se aceptan de un cliente que esté dentro de esa sala. El servidor no se fía del aviso: comprueba en Firestore que el nombre cambió o que la sala ya no existe, y solo entonces notifica a los demás.

## Eventos que envía el servidor

| Evento | Datos | Cuándo |
|---|---|---|
| `chat:mensaje` | `Mensaje` | Cada mensaje nuevo, a **todos** los de la sala, incluido quien lo envió. Evita duplicados comparando `id`. |
| `sala:presencia` | `{ salaId, participantes: Autor[] }` | Alguien entra, sale o se desconecta. Sin repetir a quien tenga varias pestañas. |
| `sala:actualizada` | `{ sala }` | El anfitrión cambió el nombre. No llega a quien emitió el aviso, que ya recibe la sala en su ack. |
| `sala:eliminada` | `{ salaId }` | El anfitrión eliminó la sala. No llega a quien emitió el aviso. Tras recibirlo, el cliente ya no está en la sala. |

## Aislamiento

Cada sala es un canal (`sala:{id}`). Los mensajes y los avisos solo llegan a quienes están en ese canal. Una conexión pertenece a una sola sala a la vez.

## Flujos recomendados

1. **Entrar a una sala:** `POST /api/salas/:id/unirse` (registra la membresía) y luego `sala:unirse` por socket.
2. **Historial:** `GET /api/salas/:id/mensajes?limite=50&antes=<fecha ISO>` (API REST, ver Swagger). Los mensajes nuevos llegan por `chat:mensaje`.
3. **Reconexión:** al reconectar, el cliente vuelve a emitir `sala:unirse`.
4. **Editar el nombre:** `PATCH /api/salas/:id`; con respuesta 200, emitir `sala:actualizada`.
5. **Eliminar la sala:** `DELETE /api/salas/:id`; con respuesta 204, emitir `sala:eliminada` y volver al dashboard.

## Videollamada: señalización WebRTC (TS-03)

El video y el audio viajan **directo entre los navegadores** (P2P, en malla: cada persona se conecta con todas las demás). Este servidor solo retransmite las ofertas SDP, las respuestas y los candidatos ICE. Hay que estar dentro de una sala (`sala:unirse`) antes de usar estos eventos.

Cada participante se identifica por el `id` de su conexión (`socket.id`), que aparece en `rtc:*`. Una persona con dos pestañas abiertas cuenta como dos participantes.

### Tipos

| Tipo | Forma |
|---|---|
| Participante de la llamada | `{ id, usuario: Autor, camara: boolean, microfono: boolean }` |
| Servidor ICE | `{ urls: string \| string[], username?, credential? }` |

### Eventos que envía el cliente

| Evento | Datos | Respuesta (ack) | Errores |
|---|---|---|---|
| `rtc:config` | ninguno | `{ ok: true, iceServers }` | |
| `rtc:unirse` | `{ camara, microfono }` | `{ ok: true, yo, participantes }`. `participantes` son quienes ya estaban en la llamada. | `NOT_IN_ROOM`, `CALL_FULL`, `UNAVAILABLE` |
| `rtc:salir` | ninguno | `{ ok: true }` | |
| `rtc:estado` | `{ camara, microfono }` | `{ ok: true }` | `NOT_IN_CALL` |
| `rtc:oferta` | `{ para, sdp }` | `{ ok: true }` | `NOT_IN_CALL`, `PEER_NOT_FOUND`, `VALIDATION_ERROR` |
| `rtc:respuesta` | `{ para, sdp }` | `{ ok: true }` | `NOT_IN_CALL`, `PEER_NOT_FOUND`, `VALIDATION_ERROR` |
| `rtc:candidato` | `{ para, candidato }` | `{ ok: true }` | `NOT_IN_CALL`, `PEER_NOT_FOUND`, `VALIDATION_ERROR` |

`para` es el `id` del destinatario. `sdp` es el objeto `RTCSessionDescriptionInit` (`{ type, sdp }`) y `candidato` el `RTCIceCandidateInit`. Solo se retransmite entre dos personas que estén en la misma sala y en la llamada; el SDP puede tener hasta 20 000 caracteres y el candidato hasta 2 000.

### Eventos que envía el servidor

| Evento | Datos | Cuándo |
|---|---|---|
| `rtc:entro` | Participante | Alguien entró a la llamada. Llega a los que ya estaban, no a quien entró. |
| `rtc:oferta` | `{ de, usuario, sdp }` | Otro participante te envía su oferta. |
| `rtc:respuesta` | `{ de, usuario, sdp }` | Otro participante responde a tu oferta. |
| `rtc:candidato` | `{ de, usuario, candidato }` | Otro participante te envía un candidato ICE. |
| `rtc:estado` | `{ id, camara, microfono }` | Alguien encendió o apagó su cámara o micrófono. |
| `rtc:salio` | `{ id, usuario }` | Alguien salió de la llamada, salió de la sala o se desconectó. Hay que cerrar la conexión con ese `id`. |

### Orden de la conexión

1. El cliente pide `rtc:config`, obtiene sus cámara y micrófono (`getUserMedia`) y emite `rtc:unirse`.
2. Quien entra **crea una `RTCPeerConnection` por cada persona** de `participantes` y les envía una `rtc:oferta`. Los que ya estaban esperan: al recibir `rtc:entro` solo preparan la conexión y la crean al llegar la oferta.
3. Quien recibe una oferta responde con `rtc:respuesta`.
4. Ambos se intercambian los candidatos ICE con `rtc:candidato` a medida que aparecen.
5. Al salir de la sala (`rtc:salir`, `sala:salir` o cierre de la pestaña) los demás reciben `rtc:salio`, cierran esa conexión y quitan su recuadro. Al cerrar, cada cliente apaga su cámara y micrófono (`track.stop()`).

### STUN y TURN

El servidor entrega los servidores ICE con `rtc:config`, tomados de variables de entorno (nunca del repositorio): `STUN_URLS`, `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`. STUN basta cuando las personas están en redes que permiten la conexión directa; TURN retransmite el video cuando una red la bloquea (por ejemplo datos móviles frente a Wi-Fi de la universidad). El máximo de personas por llamada es `RTC_MAX_PARTICIPANTES` (6 por defecto).