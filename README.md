# Visor de libro de arte

Visor estático en español latinoamericano. Sin servidor local, framework ni compilación.

## Actualizar el libro (cada vez que exportes desde Canva)

1. Instala la dependencia una sola vez: `python -m pip install pikepdf` (en Windows: `py -m pip install pikepdf`).
2. Exporta el PDF desde Canva y ejecuta en esta carpeta: `python preparar-libro.py ruta/al/export.pdf` (o, si ya reemplazaste `artbook.pdf`, solo `python preparar-libro.py`).
3. Sube los cambios (`artbook.pdf`) al repositorio. GitHub Pages se actualiza solo.

**Este paso es importante:** Canva incrusta la misma imagen una vez por cada página donde aparece. El script guarda una sola copia de cada imagen idéntica, sin recomprimir ni modificar los bytes de ninguna imagen, por lo que no se pierde calidad. Con este libro, el PDF pasó de 40 MB a 13 MB. Sin el script, GitHub rechazará el archivo cuando el libro crezca (límite de 100 MB por archivo).

El sitio carga el PDF automáticamente y descarga solo las partes de las páginas que se están viendo, en lugar del libro completo al abrirlo. No hay controles para cargar o cambiar archivos. El botón **Descargar PDF** descarga el PDF completo. PDF.js se carga desde un CDN, por lo que se requiere conexión a internet. No se necesita un backend.

## Abrir directamente en tu computadora

Los navegadores bloquean el acceso a un PDF vecino mediante `file://`. Por eso el modo local usa `book-data.js`, una copia del PDF que `preparar-libro.py` genera junto con `artbook.pdf`. Después de ejecutar el script, abre `index.html` directamente. Se necesita internet para cargar PDF.js.

`book-data.js` **no se sube a GitHub** (está en `.gitignore`): el sitio publicado no lo usa, y como es una copia del PDF un 33 % más grande, duplicaría el peso del repositorio cada vez que cambias el libro. Si clonas el repositorio en otra computadora, ejecuta `python preparar-libro.py` para generarlo.

## Controles

- Portada y contraportada individuales; las páginas interiores aparecen de dos en dos. En un PDF impar se agrega una página virtual en blanco antes de la contraportada.
- Haz clic o toca las páginas, desliza horizontalmente o usa las flechas para avanzar y retroceder con animación.
- Arrastra el control de progreso o toca cualquier punto de la barra para saltar directamente a la sección deseada. Durante el arrastre aparece el número de la página o de la pareja de páginas. Al soltar, se muestra la sección elegida. La barra también admite navegación por teclado.
- **Zoom para ver los detalles:** pellizca con dos dedos, usa la rueda del ratón o el gesto de pellizco del trackpad, haz doble toque o doble clic sobre la ilustración, o usa los botones **−** y **+** (teclas `+`, `-` y `0` para restablecer). Con el zoom activo, arrastra para desplazarte (con inercia) o usa las flechas del teclado; `Esc`, el doble toque o pasar de página vuelven al tamaño completo. Al detenerse, la zona visible se vuelve a renderizar desde el PDF con la resolución de la pantalla, para que los detalles se vean nítidos hasta un 800 %.
- Usa el botón **Descargar PDF** para guardar el archivo original. En pantallas pequeñas se muestra solo su icono.
- En pantallas pequeñas en vertical se recomienda girar el dispositivo, aunque el usuario puede continuar en vertical.

## Personalización

Edita `CONFIG` al inicio de `app.js` para ajustar la ruta del PDF, la duración de la animación, la orientación, la resolución y el zoom (`maxZoom`, `doubleTapZoom`, `zoomStep`, `maxDetailPixelRatio`, `maxDetailPixels`). La animación predeterminada dura 650 ms. Cambia las variables al inicio de `style.css` para personalizar los colores.

Exporta el libro como páginas individuales, no dobles páginas prearmadas. Las proporciones de la portada definen el tamaño de las páginas; las demás se ajustan sin recortar ni deformar. La animación simula una hoja tridimensional con sombras, no una curvatura flexible. Se respeta la preferencia de movimiento reducido.

La biblioteca PDF.js está fijada a la versión 4.10.38 (compilación legacy para navegadores). No se ofrece DRM: el PDF publicado es accesible públicamente.
