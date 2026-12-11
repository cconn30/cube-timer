// Bottom tab bar for phones (DESIGN.md 11.1): Timer / Times / Stats. Renders into
// #tabbar, which css/base.css hides on wide screens. The active tab lives in
// ctx.state.tab; ctx.actions.setTab() also updates #app[data-tab], which drives which
// panel is visible.

import { h, setChildren } from '../util/dom.js';
import { icon } from './icons.js';

const TABS = Object.freeze([
  { id: 'timer', label: 'Timer', icon: 'timer' },
  { id: 'times', label: 'Times', icon: 'list' },
  { id: 'stats', label: 'Stats', icon: 'chart' },
]);

/**
 * Render the tab bar into #tabbar and mark the active tab with aria-current="page".
 * Follows the bus event 'tab'.
 *
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @returns {() => void} unmount: removes the bus listener
 */
export function mountTabbar(ctx) {
  const nav = document.getElementById('tabbar');
  if (!nav) throw new Error('mountTabbar: #tabbar is missing from the page');
  nav.setAttribute('aria-label', 'Views');

  const buttons = TABS.map((tab) => tabButton(tab, () => ctx.actions.setTab(tab.id)));
  setChildren(nav, buttons);

  const markActive = (active) => {
    for (const button of buttons) {
      if (button.dataset.tab === active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  };
  markActive(ctx.state.tab ?? TABS[0].id);

  return ctx.bus.on('tab', (change) => markActive(change?.tab));
}

function tabButton({ id, label, icon: iconName }, onSelect) {
  return h(
    'button',
    { type: 'button', class: 'tabbar-btn', dataset: { tab: id }, onclick: onSelect },
    h('span', { class: 'tabbar-icon' }, icon(iconName, { size: 22 })),
    h('span', { class: 'tabbar-label' }, label),
  );
}
