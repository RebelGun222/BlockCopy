const frame = document.getElementById('f');

chrome.storage.local.get('blockcopy_preview').then(({ blockcopy_preview: doc }) => {
  frame.srcdoc = doc || '<p style="font:14px system-ui;padding:20px;color:#888">Нет данных для превью</p>';
  document.getElementById('info').textContent = doc ? (doc.length / 1024).toFixed(1) + ' КБ' : '';
});

document.querySelectorAll('[data-w]').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('[data-w]').forEach((x) => x.classList.toggle('on', x === b));
    const w = b.dataset.w;
    frame.style.width = w.endsWith('%') ? w : w + 'px';
  };
});
