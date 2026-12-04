// Temas do app. "claro" e "escuro" são limpos (no estilo do Notion); os outros
// três são o papel da máquina de escrever. "auto" segue o claro/escuro do aparelho.
// O tema escolhido também fica no localStorage para o theme-boot.js pintar a tela
// antes de o app carregar (sem piscar a cor errada).

export const THEMES = [
  { id: 'auto', group: 'Limpo', name: 'Automático', desc: 'Claro de dia, escuro à noite: segue o aparelho.' },
  { id: 'claro', group: 'Limpo', name: 'Claro', desc: 'Página branca e letra simples, como no Notion.' },
  { id: 'escuro', group: 'Limpo', name: 'Escuro', desc: 'Fundo escuro neutro, descansa a vista.' },
  { id: 'envelhecido', group: 'Máquina de escrever', name: 'Papel envelhecido', desc: 'Amarelado, como folha guardada numa gaveta.' },
  { id: 'noturno', group: 'Máquina de escrever', name: 'Papel carbono', desc: 'Folha escura, tinta clara. Para a madrugada.' },
  { id: 'pergaminho', group: 'Máquina de escrever', name: 'Pergaminho claro', desc: 'Mais claro, para ambientes com muita luz.' },
];

const BAR = { claro: '#ffffff', escuro: '#191919' };
const dark = window.matchMedia?.('(prefers-color-scheme: dark)');

export const isTheme = (id) => THEMES.some((t) => t.id === id);
export const resolveTheme = (id) => (id === 'auto' ? (dark?.matches ? 'escuro' : 'claro') : isTheme(id) ? id : 'envelhecido');

let chosen = 'envelhecido';

export function applyTheme(id) {
  chosen = isTheme(id) ? id : 'envelhecido';
  const real = resolveTheme(chosen);
  const root = document.documentElement;
  root.dataset.theme = real;
  root.dataset.look = real === 'claro' || real === 'escuro' ? 'notion' : 'maquina';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', BAR[real] || '#1b1712');
  try { localStorage.setItem('mr-theme', chosen); } catch { /* modo privado: só não lembra antes de carregar */ }
}

// No tema automático, acompanha a troca claro/escuro do aparelho com o app aberto.
dark?.addEventListener?.('change', () => { if (chosen === 'auto') applyTheme('auto'); });
