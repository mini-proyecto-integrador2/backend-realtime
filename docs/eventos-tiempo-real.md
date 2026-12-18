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
| `sala:presencia` | `{ salaId, participantes: (Autor & { enLlamada: boolean })[] }` | Alguien entra, sale o se desconecta del salón, y también cuando alguien entra o sale de la videollamada (Sprint 6). Sin repetir a quien tenga varias pestañas; `enLlamada` es true si alguna de sus pestañas está en la llamada. |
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
| Participante de la llamada | `{ id, usuario: Autor, camara: boolean, microfono: boolean, pantalla: boolean }` (`pantalla`: está compartiendo pantalla) |
| Servidor ICE | `{ urls: string \| string[], username?, credential? }` |

### Eventos que envía el cliente

| Evento | Datos | Respuesta (ack) | Errores |
|---|---|---|---|
| `rtc:config` | ninguno | `{ ok: true, iceServers }` | |
| `rtc:unirse` | `{ camara, microfono }` | `{ ok: true, yo, participantes, presentando }`. `participantes` son quienes ya estaban, **con su estado actual** (cámara, micrófono y pantalla); `presentando` es el `id` de quien comparte pantalla o `null`. | `NOT_IN_ROOM`, `CALL_FULL`, `UNAVAILABLE` |
| `rtc:salir` | ninguno | `{ ok: true }` | |
| `rtc:estado` | `{ camara?, microfono? }` (booleanos; basta enviar lo que cambió) | `{ ok: true, id, camara, microfono }` | `NOT_IN_CALL`, `VALIDATION_ERROR` |
| `rtc:pantalla` | `{ activa }` (booleano) | `{ ok: true, activa }` | `NOT_IN_CALL`, `VALIDATION_ERROR`, `SCREEN_IN_USE` (otra persona ya está presentando; el mensaje dice quién) |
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
| `rtc:estado` | `{ id, camara, microfono }` | Alguien encendió o apagó su cámara o micrófono (estado completo de esa persona). |
| `rtc:pantalla` | `{ id, usuario, activa }` | Alguien empezó (`true`) o dejó (`false`) de compartir pantalla. También llega con `false` si quien presentaba sale o se desconecta. |
| `rtc:salio` | `{ id, usuario }` | Alguien salió de la llamada, salió de la sala o se desconectó. Hay que cerrar la conexión con ese `id`. |

### Orden de la conexión

1. El cliente pide `rtc:config`, obtiene sus cámara y micrófono (`getUserMedia`) y emite `rtc:unirse`.
2. Quien entra **crea una `RTCPeerConnection` por cada persona** de `participantes` y les envía una `rtc:oferta`. Los que ya estaban esperan: al recibir `rtc:entro` solo preparan la conexión y la crean al llegar la oferta.
3. Quien recibe una oferta responde con `rtc:respuesta`.
4. Ambos se intercambian los candidatos ICE con `rtc:candidato` a medida que aparecen.
5. Al salir de la sala (`rtc:salir`, `sala:salir` o cierre de la pestaña) los demás reciben `rtc:salio`, cierran esa conexión y quitan su recuadro. Al cerrar, cada cliente apaga su cámara y micrófono (`track.stop()`).

### STUN y TURN

El servidor entrega los servidores ICE con `rtc:config`, tomados de variables de entorno (nunca del repositorio): `STUN_URLS`, `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`. STUN basta cuando las personas están en redes que permiten la conexión directa; TURN retransmite el video cuando una red la bloquea (por ejemplo datos móviles frente a Wi-Fi de la universidad). El máximo de personas por llamada es `RTC_MAX_PARTICIPANTES` (6 por defecto).

## Controles de la llamada (US-13) y pantalla compartida (US-14)

El servidor solo guarda y avisa **estados**; el corte real del audio y del video lo hace el navegador de cada persona.

### Micrófono y cámara (US-13)

1. **Apagar el micrófono:** `pista.enabled = false` en la pista de audio local (los demás dejan de escucharte de verdad) y `rtc:estado { microfono: false }`.
2. **Apagar la cámara:** `pista.enabled = false` en la pista de video local (los demás ven negro, así que muestran el avatar) y `rtc:estado { camara: false }`.
3. **Encender:** lo mismo con `true`.
4. Los demás reciben `rtc:estado { id, camara, microfono }` y pintan el ícono tachado en el recuadro de ese `id`.
5. **Quien entra tarde** recibe en la respuesta de `rtc:unirse` el estado de cada participante, así que pinta los íconos correctos desde el primer momento.

### Compartir pantalla (US-14)

1. **Antes de empezar:** comprobar que existe `navigator.mediaDevices.getDisplayMedia`. En la mayoría de celulares no existe: mostrar «Tu navegador no permite compartir pantalla» y no ofrecer el botón.
2. **Empezar:**
   1. Emitir `rtc:pantalla { activa: true }`. Si responde `SCREEN_IN_USE`, mostrar el mensaje (ya dice quién presenta) y no seguir.
   2. Llamar a `getDisplayMedia({ video: true })`. Si la persona cancela el diálogo (`NotAllowedError`), emitir `rtc:pantalla { activa: false }` y no mostrar error.
   3. En **cada** `RTCPeerConnection`, cambiar la pista de video por la de la pantalla con `sender.replaceTrack(pistaPantalla)`. No hay que volver a negociar: **la llamada no se corta**.
3. **Detener:** desde el botón de la app **o** desde el botón «Dejar de compartir» del navegador (evento `pistaPantalla.onended`):
   1. `sender.replaceTrack(pistaCamara)` en cada conexión (si la cámara estaba apagada, la pista vuelve con `enabled = false`).
   2. Detener la pista de pantalla con `stop()`.
   3. Emitir `rtc:pantalla { activa: false }`.
4. **Los demás:** al recibir `rtc:pantalla { activa: true }`, ponen el recuadro de esa persona como principal y muestran «Ana está presentando»; con `false`, vuelven a la cuadrícula. Quien presenta ve «Estás presentando».
5. **Quien entra mientras alguien presenta:** `presentando` en la respuesta de `rtc:unirse` dice quién es, para mostrar el modo presentación desde el inicio.
6. **Solo audio:** para que `replaceTrack` funcione aunque alguien haya entrado sin cámara, cada conexión debe tener desde el inicio un emisor de video. Se logra con `pc.addTransceiver('video', { direction: 'sendrecv' })` cuando no hay pista de cámara.

### Ejemplo de una sesión

```
Ana  → rtc:estado { microfono: false }        → los demás: rtc:estado { id: ana, camara: true, microfono: false }
Ana  → rtc:pantalla { activa: true }          → los demás: rtc:pantalla { id: ana, usuario, activa: true }
Beto → rtc:pantalla { activa: true }          ← { ok: false, error: { code: SCREEN_IN_USE, message: "ana ya está presentando…" } }
Carla entra → rtc:unirse                      ← { participantes: [ana (pantalla: true, microfono: false), beto…], presentando: ana }
Ana  → rtc:pantalla { activa: false }         → los demás: rtc:pantalla { id: ana, activa: false }
```
