# Visor de libro de arte

Visor estático en español latinoamericano. Sin servidor local, framework ni compilación. Incluye un PDF de muestra de seis páginas.

## Publicar en GitHub Pages

1. Sustituye `artbook.pdf` por tu PDF, conservando el nombre.
2. Sube `index.html`, `style.css`, `app.js` y `artbook.pdf` al repositorio.
3. Activa GitHub Pages (Settings > Pages > Deploy from a branch).

El sitio carga el PDF automáticamente. No hay controles para cargar o cambiar archivos. El botón **Descargar PDF** descarga el PDF original de la ruta configurada. PDF.js se carga desde un CDN, por lo que se requiere conexión a internet para renderizar el PDF publicado. No se necesita un backend.

## Abrir directamente en tu computadora

Extrae todos los archivos en una carpeta y abre `index.html`. La muestra incluida funciona sin internet, gracias a sus páginas prerenderizadas en `book-data.js`.

Si cambias `artbook.pdf`, actualiza también la copia local para que ambos modos muestren y descarguen el mismo libro. El archivo `preparar-libro.py` es una utilidad opcional para el propietario del sitio: abre una terminal en la carpeta y ejecuta `python preparar-libro.py` (o `py preparar-libro.py` en Windows si corresponde). Genera `book-data.js` automáticamente, sin servidor ni dependencias adicionales. Solo hace falta realizar este paso al cambiar el PDF para la apertura local. No es necesario subir la utilidad ni `book-data.js` a GitHub Pages. La nueva copia local usa PDF.js desde internet para renderizar sus páginas.

Los navegadores bloquean normalmente el acceso automático a un PDF vecino mediante `file://`. Por ello, el modo local usa `book-data.js`, con los bytes originales del PDF. Su botón de descarga guarda esos mismos bytes. El modo publicado usa únicamente `artbook.pdf`. No confundas las dos copias si cambias el libro.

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
