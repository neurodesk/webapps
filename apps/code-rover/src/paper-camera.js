import { action, box, group, node, note, status } from './study-tools.js';

// Draw a downsampled copy in the current view. No data URL, file name,
// EXIF metadata or pixels enter the journal, a Python worker or a room.
export function paperCamera() {
  const photo = node('input'),
    canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  const info = status('paperPhotoStatus');
  let serial = 0;
  photo.type = 'file';
  photo.accept = 'image/png,image/jpeg,image/webp';
  photo.setAttribute('capture', 'environment');
  photo.dataset.neurodeskInput = 'metadata';
  photo.id = 'paperPhoto';
  photo.setAttribute('aria-label', 'Take a photo of my working');
  const library = photo.cloneNode();
  library.id = 'storedPhoto';
  library.removeAttribute('capture');
  library.setAttribute('aria-label', 'Choose a saved photo of my working');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'My handwritten working. Type a text copy in the transcription field.');
  const remove = action('clearPhoto', 'Remove photo', clear);
  const rotate = action('rotatePhoto', 'Rotate 90°', () => {
    const tmp = node('canvas');
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    tmp.getContext('2d').drawImage(canvas, 0, 0);
    canvas.width = tmp.height;
    canvas.height = tmp.width;
    const c = canvas.getContext('2d');
    c.translate(canvas.width, 0);
    c.rotate(Math.PI / 2);
    c.drawImage(tmp, 0, 0);
    tmp.width = tmp.height = 0;
  });
  function clear() {
    serial++;
    photo.value = library.value = '';
    canvas.width = canvas.height = 0;
    rotate.hidden = remove.hidden = canvas.hidden = true;
    info.textContent = '';
  }
  clear();
  photo.onchange = library.onchange = async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    clear();
    const supported = file.type
      ? /^image\/(png|jpeg|webp)$/.test(file.type)
      : /\.(png|jpe?g|webp)$/i.test(file.name);
    if (!supported || file.size > 12000000) {
      info.textContent = 'Choose a JPEG, PNG or WebP up to 12 MB.';
      return;
    }
    const ticket = serial;
    info.textContent = 'Preparing the page on this device…';
    try {
      const bitmap = await createImageBitmap(file);
      try {
        if (ticket !== serial || !canvas.isConnected) return;
        const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        rotate.hidden = remove.hidden = canvas.hidden = false;
        info.textContent = 'Photo ready. Compare each line with your transcription.';
      } finally {
        bitmap.close();
      }
    } catch {
      if (ticket === serial) info.textContent = 'Could not read that photo. Try a JPEG or continue on paper.';
    }
  };
  return {
    panel: box(
      node('strong', 'My handwritten working'),
      note(
        'Optional. Keep names out of the photo. It stays in this view and disappears when you leave or switch questions. You mark the handwriting. Python checks only your transcription.',
      ),
      note('Take a photo · camera on supported phones'),
      photo,
      note('Or choose a saved JPEG, PNG or WebP up to 12 MB.'),
      library,
      canvas,
      group(rotate, remove),
      info,
    ),
    clear,
  };
}
