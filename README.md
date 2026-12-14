# Visor de libro de arte

Visor estático en español latinoamericano. Sin servidor local, framework ni compilación.

## Actualizar el libro (cada vez que exportes desde Canva)

1. Instala las dependencias una sola vez: `python -m pip install pikepdf pypdfium2 pillow` (en Windows: `py -m pip install pikepdf pypdfium2 pillow`).
2. Exporta el PDF desde Canva y ejecuta en esta carpeta: `python preparar-libro.py ruta/al/export.pdf` (o, si ya reemplazaste `artbook.pdf`, solo `python preparar-libro.py`).
3. Sube los cambios (`artbook.pdf` y la carpeta `previews/`) al repositorio. GitHub Pages se actualiza solo.

**Este paso es importante:** Canva incrusta la misma imagen una vez por cada página donde aparece. El script guarda una sola copia de cada imagen idéntica, sin recomprimir ni modificar los bytes de ninguna imagen, por lo que no se pierde calidad. Con este libro, el PDF pasó de 40 MB a 13 MB. Sin el script, GitHub rechazará el archivo cuando el libro crezca (límite de 100 MB por archivo).

El script también crea `previews/`: una imagen pequeña de cada página (unos 15 KB cada una, unos 400 KB en total) y `previews.json`. El visor las muestra al instante mientras dibuja cada página en alta calidad desde el PDF; **la página definitiva siempre sale del PDF**. `previews.json` guarda el tamaño exacto del PDF del que salieron: si alguna vez subes un `artbook.pdf` nuevo sin volver a ejecutar el script, el visor ignora las vistas previas viejas (nunca muestra páginas de otra versión) y funciona igual, solo que sin esa carga instantánea. `pypdfium2` y `pillow` solo se usan para las vistas previas; sin ellos, el script optimiza el PDF y las omite.

## Cómo carga el sitio

- La portada aparece en menos de un segundo (su vista previa) y se vuelve nítida en cuanto llega su parte del PDF.
- Al pasar de página, la hoja gira **de inmediato**. Si una página aún no está lista, se ve su vista previa y se reemplaza por la versión nítida en cuanto termina de dibujarse. Las páginas siguientes se preparan por adelantado en la dirección de lectura.
- Si tocas varias veces seguidas, las vueltas se encadenan con una animación más rápida y llegas exactamente a la página pedida.
- Después de mostrar las páginas visibles, el resto del libro se descarga en segundo plano (barra fina sobre los controles). Si el navegador tiene activado el **ahorro de datos**, no se descarga en segundo plano: cada página se descarga solo al verla.
- El sitio descarga solo las partes del PDF que necesita (solicitudes por rangos, que GitHub Pages admite). Si un servidor no las admite, descarga el PDF completo mostrando el progreso, y todo funciona igual.
- El botón **Descargar PDF** descarga el PDF completo. PDF.js se carga desde un CDN, por lo que se requiere conexión a internet. No se necesita un backend.

## Abrir directamente en tu computadora

Los navegadores bloquean el acceso a un PDF vecino mediante `file://`. Por eso el modo local usa `book-data.js`, una copia del PDF que `preparar-libro.py` genera junto con `artbook.pdf`. Después de ejecutar el script, abre `index.html` directamente. Se necesita internet para cargar PDF.js. (En este modo no se usan las vistas previas.)

`book-data.js` **no se sube a GitHub** (está en `.gitignore`): el sitio publicado no lo usa, y como es una copia del PDF un 33 % más grande, duplicaría el peso del repositorio cada vez que cambias el libro. Si clonas el repositorio en otra computadora, ejecuta `python preparar-libro.py` para generarlo.

## Controles

- Portada y contraportada individuales; las páginas interiores aparecen de dos en dos, unidas sin línea ni sombra en el centro. En un PDF impar se agrega una página virtual en blanco antes de la contraportada.
- Haz clic o toca las páginas, desliza horizontalmente o usa las flechas para avanzar y retroceder con animación.
- Arrastra el control de progreso o toca cualquier punto de la barra para saltar directamente a la sección deseada. Durante el arrastre aparece una miniatura de las páginas de destino con su número. Al soltar, se muestra la sección elegida. La barra también admite navegación por teclado.
- **Zoom para ver los detalles:** pellizca con dos dedos, usa la rueda del ratón o el gesto de pellizco del trackpad, haz doble toque o doble clic sobre la ilustración, o usa los botones **−** y **+** (teclas `+`, `-` y `0` para restablecer). Con el zoom activo, arrastra para desplazarte (con inercia) o usa las flechas del teclado; `Esc`, el doble toque o pasar de página vuelven al tamaño completo. Al detenerse, la zona visible se vuelve a renderizar desde el PDF con la resolución de la pantalla, para que los detalles se vean nítidos hasta un 800 %.
- **Pantalla completa:** botón junto a **Descargar PDF**, o la tecla `F`. En iPhone, Safari no permite pantalla completa para páginas web; ahí el botón activa un modo inmersivo que oculta los controles y deja todo el espacio al libro (se sale con el mismo botón o con `Esc`). En iPhone también puedes usar *Compartir → Agregar a inicio* para abrir el libro como una app, sin barras del navegador.
- Usa el botón **Descargar PDF** para guardar el archivo original. En pantallas pequeñas se muestra solo su icono.
- En pantallas pequeñas en vertical se recomienda girar el dispositivo, aunque el usuario puede continuar en vertical.

## Personalización

Edita `CONFIG` al inicio de `app.js`:

- **Libro y animación:** `pdf` (ruta del PDF), `previews` (carpeta de vistas previas; `''` para no usarlas), `turnMs` (duración de la vuelta de página, 650 ms), `fastTurnMs` (vueltas encadenadas, 360 ms), `rotatePrompt`.
- **Calidad y memoria:** `maxPixelRatio`, `maxPagePixels`, `cacheMegapixels` (memoria para páginas ya dibujadas), `parallelRenders`, `thumbWidth`.
- **Carga:** `preloadAhead` y `preloadBehind` (pliegos que se preparan por adelantado hacia adelante y hacia atrás), `rangeChunkSize` (tamaño de cada parte del PDF que se descarga), `backgroundStep` (tamaño de cada paso de la descarga en segundo plano).
- **Zoom:** `maxZoom`, `doubleTapZoom`, `zoomStep`, `maxDetailPixelRatio`, `maxDetailPixels`.

Cambia las variables al inicio de `style.css` para personalizar los colores. Si prefieres una sombra suave en el centro del libro abierto, como el pliegue de un libro físico, cambia `--gutter-shadow` de `0` a `1` (o un valor intermedio, como `0.5`).

Exporta el libro como páginas individuales, no dobles páginas prearmadas. Las proporciones de la portada definen el tamaño de las páginas; las demás se ajustan sin recortar ni deformar. La animación simula una hoja tridimensional con sombras, no una curvatura flexible. Se respeta la preferencia de movimiento reducido.

La biblioteca PDF.js está fijada a la versión 4.10.38 (compilación legacy para navegadores). No se ofrece DRM: el PDF publicado es accesible públicamente.
