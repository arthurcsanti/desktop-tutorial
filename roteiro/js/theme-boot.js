// Pinta o tema antes de o app carregar. A mesma regra está em theme.js.
(function () {
  try {
    var t = localStorage.getItem('mr-theme') || 'envelhecido';
    if (t === 'auto') t = window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'escuro' : 'claro';
    if (!/^(claro|escuro|envelhecido|noturno|pergaminho)$/.test(t)) t = 'envelhecido';
    var notion = t === 'claro' || t === 'escuro';
    document.documentElement.dataset.theme = t;
    document.documentElement.dataset.look = notion ? 'notion' : 'maquina';
    var m = document.querySelector('meta[name="theme-color"]');
    if (m && notion) m.setAttribute('content', t === 'claro' ? '#ffffff' : '#191919');
  } catch (e) { /* segue com o tema padrão */ }
})();
