// слайдер
function initSlider() {
  var el = document.querySelector('.slider');
  if (!el) return;
  var delay = +el.dataset.autoplay;
  el.querySelector('.slider-track').textContent = 'JS OK ' + delay;
}
initSlider();
