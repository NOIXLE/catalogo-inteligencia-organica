"""Opcional: actualiza la copia local del PDF. No inicia ningún servidor.
Uso: python preparar-libro.py (o python preparar-libro.py otro.pdf)
Solo se necesita al cambiar el PDF para abrir index.html directamente.
"""
import base64
import json
import sys
from pathlib import Path

folder = Path(__file__).resolve().parent
source = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else folder / 'artbook.pdf'
contents = source.read_bytes()
if not contents.startswith(b'%PDF-'):
    raise SystemExit('El archivo no parece ser un PDF válido.')
data = {'name': source.name, 'base64': base64.b64encode(contents).decode('ascii')}
(folder / 'book-data.js').write_text('window.ARTBOOK_DATA = ' + json.dumps(data, ensure_ascii=True) + ';\n', encoding='utf-8')
if source != folder / 'artbook.pdf':
    (folder / 'artbook.pdf').write_bytes(contents)
print('Listo: book-data.js y artbook.pdf corresponden al mismo libro.')
