# PICH PRO · Editor de afinación

App web (PWA) para afinar voces y solistas, en la compu y en el iPad. No necesita instalar nada: se abre desde el navegador y se puede agregar a la pantalla de inicio.

**Abrir:** https://18-afk.github.io/PICH_PRO/

## Qué hace

- **Modos de detección:** *Melódico* (voz o instrumento solista, el más usado para voces) y *Percusivo* (batería y golpes: volumen, afinación de cada golpe y formante).
- **Detecta las notas** y las dibuja como bloques sobre un piano. La línea dentro de cada nota es el tono real (vibrato y deriva).
- **Afinar arrastrando:** con el **Imán** la nota cae justo en el semitono; con Alt (o el imán apagado) se mueve libre. **Doble toque** centra la nota.
- **Autoafinar natural** por escala (detecta la tonalidad): mueve el centro de cada nota, corrige la deriva sin tocar la entrada ni la salida de la nota y hace transiciones suaves entre notas.
- **Por nota (inspector):** vibrato (0–200 %), velocidad del vibrato, retardo del vibrato, agregar vibrato a notas planas, corregir deriva, transición (ms), formante (timbre) y volumen. Doble clic en un control lo regresa a su valor normal.
- **Herramientas de arrastre** (cómodas en iPad): Tono, Vibrato, Deriva, Formante, Volumen, Cortar y Elegir. Arrastra sobre la nota hacia arriba o abajo.
- **A/B** para comparar con el original, repetir la selección, deshacer/rehacer ilimitado.
- **Grabar** con el micrófono directo en la app.
- **Exportar** WAV 24-bit afinado y la melodía en **MIDI** (sirve para MIDI_MAGIC).
- Guarda el último proyecto en el dispositivo (botón "Continuar").

## Controles

| Acción | Compu | iPad |
|---|---|---|
| Mover nota | arrastrar | arrastrar con el dedo o Apple Pencil |
| Zoom | Ctrl/⌘ + rueda, pellizco en trackpad, + / − | pellizcar con dos dedos |
| Desplazarse | rueda / trackpad | arrastrar en un espacio vacío o con dos dedos |
| Herramientas | teclas 1–7 | botones de la barra |
| Reproducir | Espacio | ▶ |
| Subir/bajar selección | ↑ ↓ (Alt = 10 cents) | botones del inspector |
| Deshacer | Ctrl/⌘ + Z | ↶ |

## Cómo funciona (técnico)

- Todo corre en el navegador, sin servidor: `js/dsp.js` (YIN con FFT, segmentación en notas, marcas de periodo y PSOLA con cambio de tono variable que conserva los formantes) dentro de un Web Worker (`js/worker.js`).
- Al editar solo se vuelve a procesar el tramo que cambió.
- `sw.js` deja la app disponible sin conexión. **Sube `CACHE` en `sw.js` cada vez que cambies archivos.**

## Publicar

Settings → Pages → Branch `main` / carpeta `/ (root)` → Save.
