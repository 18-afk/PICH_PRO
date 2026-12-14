# PICH PRO · Editor de afinación

App web (PWA) para afinar voces y solistas, en la compu y en el iPad. No necesita instalar nada: se abre desde el navegador y se puede agregar a la pantalla de inicio.

**Abrir:** https://18-afk.github.io/PICH_PRO/

## Qué hace

- **Detecta las notas** de una voz o instrumento solista (YIN) y las dibuja como bloques sobre un piano.
- **Afinar arrastrando:** toca una nota y muévela arriba o abajo. Con el **Imán** cae justo en el semitono; con Alt (o el imán apagado) se mueve libre.
- **Doble toque / doble clic** en una nota: la centra en el semitono más cercano.
- **Inspector** de la selección: ±1 semitono, ±10 cents, Centrar, Vibrato (0–200 %), Corregir deriva, Volumen por nota, Unir, Restablecer.
- **Autoafinar** por escala (detecta la tonalidad sola): cuánto llevar al centro, cuánta deriva corregir y cuánto vibrato dejar. Se aplica a la selección o a todo.
- **Herramientas:** Tono (mover), Cortar (divide una nota donde tocas), Elegir (recuadro).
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
| Reproducir | Espacio | ▶ |
| Subir/bajar selección | ↑ ↓ (Alt = 10 cents) | botones del inspector |
| Deshacer | Ctrl/⌘ + Z | ↶ |

## Cómo funciona (técnico)

- Todo corre en el navegador, sin servidor: `js/dsp.js` (YIN con FFT, segmentación en notas, marcas de periodo y PSOLA con cambio de tono variable que conserva los formantes) dentro de un Web Worker (`js/worker.js`).
- Al editar solo se vuelve a procesar el tramo que cambió.
- `sw.js` deja la app disponible sin conexión. **Sube `CACHE` en `sw.js` cada vez que cambies archivos.**

## Publicar

Settings → Pages → Branch `main` / carpeta `/ (root)` → Save.
