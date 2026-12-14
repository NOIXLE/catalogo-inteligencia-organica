"""Prepara el libro para publicarlo. No inicia ningún servidor.

Uso:  python preparar-libro.py              (optimiza artbook.pdf)
      python preparar-libro.py export.pdf   (optimiza otro PDF y lo guarda como artbook.pdf)

Ejecútalo cada vez que exportes el libro desde Canva:
1. Optimiza el PDF SIN PERDER CALIDAD: Canva incrusta la misma imagen una vez por
   página; aquí se guarda una sola copia de cada imagen idéntica (los bytes de cada
   imagen no se modifican). Además se reorganiza para que el visor pueda descargar
   solo las páginas que se están viendo.
2. Crea vistas previas pequeñas de cada página (carpeta previews/, unos 15 KB por
   página). El visor las muestra al instante mientras dibuja cada página en alta
   calidad desde el PDF; la página definitiva siempre sale del PDF.
3. Genera book-data.js, la copia local para abrir index.html directamente sin servidor.
   book-data.js no se sube a GitHub (está en .gitignore).

Requiere:  python -m pip install pikepdf pypdfium2 pillow
           (en Windows: py -m pip install pikepdf pypdfium2 pillow)
pypdfium2 y pillow solo se usan para las vistas previas, que son opcionales.
"""
import base64
import hashlib
import json
import sys
from pathlib import Path

try:
    import pikepdf
except ImportError:
    raise SystemExit('Falta pikepdf. Instálalo con:  python -m pip install pikepdf pypdfium2 pillow')

PREVIEW_SIZE = 640     # Longest side of each preview, in pixels.
PREVIEW_QUALITY = 75   # WebP quality of the previews.

folder = Path(__file__).resolve().parent
target = folder / 'artbook.pdf'
previews_folder = folder / 'previews'
source = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else target
if not source.read_bytes()[:5] == b'%PDF-':
    raise SystemExit('El archivo no parece ser un PDF válido.')


def deduplicate(pdf):
    """Make every reference to identical image data point at one shared object."""
    canonical, replace = {}, {}
    for obj in pdf.objects:
        if isinstance(obj, pikepdf.Stream) and obj.get('/Subtype') == '/Image':
            # Same raw bytes AND same dictionary = the very same image.
            key = hashlib.sha256(obj.read_raw_bytes() + repr(sorted(
                (k, repr(v)) for k, v in obj.items() if k != '/Length')).encode()).hexdigest()
            if key in canonical:
                replace[obj.objgen] = canonical[key]
            else:
                canonical[key] = obj
    if not replace:
        return 0

    # Rewrite every reference in the file (pages, forms, masks, patterns...).
    def relink(container):
        keys = list(container.keys()) if isinstance(container, pikepdf.Dictionary) else range(len(container))
        for key in keys:
            value = container[key]
            if not isinstance(value, pikepdf.Object):
                continue  # Numbers and booleans arrive as plain Python values.
            if value.is_indirect:
                if value.objgen in replace:
                    container[key] = replace[value.objgen]
            elif isinstance(value, (pikepdf.Dictionary, pikepdf.Array)):
                relink(value)

    for obj in list(pdf.objects):
        if isinstance(obj, pikepdf.Stream):
            relink(obj.stream_dict)
        elif isinstance(obj, (pikepdf.Dictionary, pikepdf.Array)):
            relink(obj)
    return len(replace)


def make_previews(pdf_path):
    """Small WebP image of every page, plus previews.json describing them.

    The viewer only uses them if previews.json names the exact size of the
    published artbook.pdf, so stale previews from an older PDF are ignored."""
    try:
        import pypdfium2 as pdfium
    except ImportError:
        print('Vistas previas omitidas (opcional): instala pypdfium2 y pillow para crearlas.')
        return
    previews_folder.mkdir(exist_ok=True)
    for old in previews_folder.glob('p*.webp'):
        old.unlink()
    document = pdfium.PdfDocument(str(pdf_path))
    try:
        first_width, first_height = document[0].get_size()
        total = 0
        for number, page in enumerate(document, 1):
            width, height = page.get_size()
            image = page.render(scale=PREVIEW_SIZE / max(width, height)).to_pil()
            path = previews_folder / f'p{number}.webp'
            image.save(path, 'WEBP', quality=PREVIEW_QUALITY, method=6)
            total += path.stat().st_size
        manifest = {
            'pdfBytes': pdf_path.stat().st_size,
            'pages': len(document),
            'width': first_width,
            'height': first_height,
            'file': 'p{n}.webp',
        }
        (previews_folder / 'previews.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
        print(f'Vistas previas: {len(document)} páginas, {total / 1e3:.0f} KB en total.')
    finally:
        document.close()


before = source.stat().st_size
with pikepdf.open(source) as pdf:
    removed = deduplicate(pdf)
    temp = folder / 'artbook.tmp.pdf'
    # Unreferenced duplicates are dropped on save. Streams are recompressed
    # losslessly; JPEG data is copied byte for byte. Object streams keep all page
    # dictionaries together near the start, which is what PDF.js reads first.
    # (Measured: "linearized" files load SLOWER in PDF.js, because they scatter
    # the page dictionaries that PDF.js visits before showing the first page.)
    pdf.save(temp, object_stream_mode=pikepdf.ObjectStreamMode.generate,
             compress_streams=True, recompress_flate=True)
temp.replace(target)
after = target.stat().st_size
print(f'PDF: {before / 1e6:.1f} MB -> {after / 1e6:.1f} MB '
      f'({removed} imágenes duplicadas eliminadas, sin pérdida de calidad).')

make_previews(target)

contents = target.read_bytes()
data = {'name': target.name, 'base64': base64.b64encode(contents).decode('ascii')}
(folder / 'book-data.js').write_text('window.ARTBOOK_DATA = ' + json.dumps(data, ensure_ascii=True) + ';\n', encoding='utf-8')
print('Listo: artbook.pdf, previews/ y book-data.js corresponden al mismo libro.')
