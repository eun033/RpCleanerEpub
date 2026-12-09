// ==UserScript==
// @name         🐡 crack-tool
// @namespace    https://github.com/eun033/gpt-codex-work
// @version      0.11
// @description  프로필 영역 접기, 현재 채팅방 강조, 모바일 웹앱 새로고침, 작품 상세 탭 및 정보 영역 정렬을 제공합니다.
// @author       You
// @match        https://crack.wrtn.ai/*
// @grant        none
// @run-at       document-end
// ==/UserScript==

(() => {
  'use strict';

  const HEADING = 'h1,h2,h3,h4,h5,h6,[role="heading"],[data-ccp-toggle]';
  const CAROUSEL = '[aria-roledescription="carousel"]';
  const SIDEBAR = 'aside,[data-sidebar="sidebar"],[data-testid="sidebar"],.bg-sidebar,' +
    '[data-crack-ui-chat-list-panel],[data-crack-ui-mobile-chat-list-popover]';
  const entries = new Map();
  const marked = new Map();
  let profilePath = location.pathname;
  let storyDetail;
  let initializedStoryPath;
  let pending = false;

  const style = document.createElement('style');
  style.textContent = `
    [data-ccp-hidden] { display: none !important; }
    [data-ccp-toggle] {
      cursor: pointer; text-align: left; box-sizing: border-box;
      min-height: 36px; padding-block: 6px; overflow-wrap: anywhere;
    }
    [data-ccp-toggle]::after {
      content: '▸'; display: inline-block; margin-inline-start: .6em;
      font-size: .85em; opacity: .65;
    }
    [data-ccp-toggle][aria-expanded="true"]::after { content: '▾'; }
    [data-ccp-toggle]:focus-visible { outline: 2px solid currentColor; outline-offset: 4px; }
    a[data-cca-current] {
      background-color: #fff !important;
      color: #111 !important;
      --icon_primary: #111;
      --icon_secondary: #555;
      --icon_tertiary: #666;
    }
    a[data-cca-current] * {
      color: #111 !important;
    }
    a[data-cca-current]:not(:focus-visible) {
      outline: 1px dashed #000 !important;
      outline-offset: -1px !important;
    }
    #ccr-refresh {
      all: initial; position: fixed; z-index: 2147483000;
      right: max(2px, env(safe-area-inset-right, 0px));
      box-sizing: border-box; width: 44px; height: 44px; padding: 0;
      display: grid; place-items: center; cursor: pointer; touch-action: manipulation;
      color: #333; text-align: left;
    }
    #ccr-refresh > span {
      display: grid; place-items: center; width: 28px; height: 28px;
      border-radius: 50%; background: #fff; color: #333;
      box-shadow: 0 2px 8px #0002; pointer-events: none;
    }
    #ccr-refresh svg { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.8; }
    #ccr-refresh:focus-visible { outline: 2px solid #333; outline-offset: -2px; border-radius: 50%; }
  `;
  document.head.append(style);

  function restore(heading, entry) {
    entry.hidden.forEach(node => node.removeAttribute('data-ccp-hidden'));
    heading.removeAttribute('data-ccp-toggle');
    for (const [name, value] of Object.entries(entry.attributes)) {
      if (value === null) heading.removeAttribute(name);
      else heading.setAttribute(name, value);
    }
    heading.removeEventListener('click', entry.click);
    heading.removeEventListener('keydown', entry.keydown);
    entries.delete(heading);
  }

  function roomPath(url) {
    const path = url.pathname.replace(/\/$/, '');
    return url.origin === location.origin &&
      /^\/(?:stories\/[^/]+\/episodes|characters\/[^/]+\/chats|u\/[^/]+\/c)\/[^/]+$/.test(path)
      ? path : '';
  }

  function refreshActiveChat() {
    const current = roomPath(new URL(location.href));
    const matches = new Set();
    if (current) {
      for (const link of document.querySelectorAll('a[href]')) {
        // 사이드바에 별도 표식이 없어도 순정 '채팅방 메뉴'를 포함한 목록 행은 찾는다.
        if (!link.closest(SIDEBAR) && !link.querySelector('button[aria-label="채팅방 메뉴"]')) continue;
        const href = link.getAttribute('href').trim();
        if (!href || href.startsWith('#') || href.startsWith('?')) continue;
        let path;
        try { path = roomPath(new URL(href, location.href)); }
        catch { continue; }
        if (path === current) matches.add(link);
      }
    }
    for (const [link, previous] of marked) {
      if (matches.has(link)) continue;
      link.removeAttribute('data-cca-current');
      if (link.getAttribute('aria-current') === 'page') {
        if (previous === null) link.removeAttribute('aria-current');
        else link.setAttribute('aria-current', previous);
      }
      marked.delete(link);
    }
    for (const link of matches) {
      if (!marked.has(link)) marked.set(link, link.getAttribute('aria-current'));
      link.setAttribute('data-cca-current', '');
      link.setAttribute('aria-current', 'page');
    }
  }

  function isStoryProfile() {
    if (!/^\/profile(?:\/|$)/.test(location.pathname)) return false;
    const type = new URLSearchParams(location.search).get('type');
    if (type && type !== 'story') return false;
    return [...document.querySelectorAll('[role="tab"][aria-selected="true"]')]
      .some(tab => tab.textContent.trim() === '작품');
  }

  function reorderStoryInfo(infoTab) {
    const panel = document.getElementById(infoTab.getAttribute('aria-controls'));
    if (panel?.getAttribute('data-state') !== 'active') return;
    const content = panel.firstElementChild;
    if (!content) return;

    const titles = ['시리즈', '업데이트 정보', '상세 설명'];
    const divider = '[role="none"][data-orientation="horizontal"]';
    const priority = block => {
      const title = block.querySelector(':scope > p, :scope > a > span');
      const index = titles.indexOf(title?.textContent.trim());
      return index < 0 ? titles.length : index;
    };
    const children = [...content.children];
    const blocks = children.filter(child => !child.matches(divider))
      .sort((a, b) => priority(a) - priority(b));
    const move = content.moveBefore ?? content.insertBefore;
    // 구분선은 기존 자리에 두고 같은 부모 안에서 콘텐츠의 순서만 바꾼다.
    children.forEach((child, index) => {
      const next = child.matches(divider) ? child : blocks.shift();
      const current = content.children[index];
      if (next !== current) move.call(content, next, current);
    });
  }

  function refreshStoryDetail() {
    const path = /^\/detail\/[^/]+\/?$/.test(location.pathname) ? location.pathname.replace(/\/$/, '') : '';
    if (initializedStoryPath !== path) initializedStoryPath = undefined;
    const previewTab = path && document.querySelector('[role="tablist"] > button[role="tab"][aria-controls$="-content-preview"]');
    const tabs = previewTab?.parentElement;
    const infoTab = tabs?.querySelector(':scope > button[role="tab"][aria-controls$="-content-info"]');
    const commentTab = tabs?.querySelector(':scope > button[role="tab"][aria-controls$="-content-comment"]');
    const previous = storyDetail;
    if (previous && (!commentTab || previous.path !== path || previous.previewTab !== previewTab || previous.infoTab !== infoTab)) {
      if (previous.moved && previous.infoTab.nextElementSibling === previous.previewTab) {
        previous.infoTab.before(previous.previewTab);
      }
      storyDetail = undefined;
    }
    if (!infoTab || !commentTab) return;

    const state = storyDetail ??= { path, infoTab, previewTab };
    if (infoTab.compareDocumentPosition(previewTab) & Node.DOCUMENT_POSITION_PRECEDING) {
      previewTab.before(infoTab);
      state.moved = true;
    }
    if (initializedStoryPath !== path && tabs.querySelector(':scope > [role="tab"][aria-selected="true"]')) {
      initializedStoryPath = path;
      if (previewTab.getAttribute('aria-selected') === 'true') {
        // Radix는 마우스 버튼을 누를 때 활성 탭을 변경한다.
        infoTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        schedule();
        return;
      }
    }
    reorderStoryInfo(infoTab);
  }

  function findSection(heading, root) {
    if (heading.textContent.trim() === '전체 목록') return null;
    // ponytail: 제목 1개 + carousel 1개인 현재 프로필 구조만 처리. 구조 변경 시 이 탐색을 수정한다.
    for (let node = heading.parentElement; node && node !== root; node = node.parentElement) {
      if (node.querySelectorAll(HEADING).length !== 1) return null;
      const carousels = node.querySelectorAll(CAROUSEL);
      if (carousels.length > 1) return null;
      if (carousels.length === 1 && !heading.contains(carousels[0])) return node;
    }
    return null;
  }

  function update(heading, entry) {
    entry.hidden.forEach(node => node.removeAttribute('data-ccp-hidden'));
    entry.hidden = [];
    for (let node = heading; node !== entry.section; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling === node) continue;
        entry.hidden.push(sibling);
        if (!entry.open) sibling.setAttribute('data-ccp-hidden', '');
      }
    }
    heading.setAttribute('aria-expanded', String(entry.open));
  }

  function refresh() {
    pending = false;
    syncMobileRefresh();
    refreshActiveChat();
    refreshStoryDetail();
    const active = isStoryProfile();
    const root = document.querySelector('main') || document.body;
    for (const [heading, entry] of entries) {
      if (!active || profilePath !== location.pathname || !heading.isConnected ||
          findSection(heading, root) !== entry.section) restore(heading, entry);
    }
    profilePath = location.pathname;
    if (!active) return;

    for (const heading of root.querySelectorAll(HEADING)) {
      const section = findSection(heading, root);
      if (!section) continue;
      let entry = entries.get(heading);
      if (!entry) {
        // 기존 링크/버튼이 있는 제목에는 중첩된 조작을 추가하지 않는다.
        if (heading.matches('a,button,[role="button"]') ||
            heading.querySelector('a,button,input,select,textarea,[tabindex]')) continue;
        entry = {
          section, open: false, hidden: [],
          attributes: Object.fromEntries(['role', 'tabindex', 'aria-expanded']
            .map(name => [name, heading.getAttribute(name)])),
          click() { entry.open = !entry.open; update(heading, entry); },
          keydown(event) {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            entry.click();
          },
        };
        entries.set(heading, entry);
        heading.setAttribute('data-ccp-toggle', '');
        heading.setAttribute('role', 'button');
        heading.setAttribute('tabindex', '0');
        heading.addEventListener('click', entry.click);
        heading.addEventListener('keydown', entry.keydown);
      }
      update(heading, entry);
    }
  }

  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(refresh);
  }

  function installMobileRefresh() {
    const mobile = matchMedia('(pointer: coarse) and (max-width: 900px)');
    const standalone = matchMedia('(display-mode: standalone)');
    const minimal = matchMedia('(display-mode: minimal-ui)');
    const available = () => mobile.matches && (standalone.matches || minimal.matches || navigator.standalone === true);
    const excluded = 'a,button,input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="dialog"],' + SIDEBAR;
    let gesture = null;
    let button = null;
    let timer;
    let path = location.pathname;

    function hide() {
      gesture = null;
      clearTimeout(timer);
      button?.remove();
      button = null;
    }

    function sync() {
      if (!available() || path !== location.pathname || (button && !button.isConnected)) hide();
      path = location.pathname;
      if (!button) return;
      // 기존 클라이언트에서 확인된 헤더 표식을 사용하고, 못 찾으면 56px 아래에 겹쳐 표시한다.
      let bottom = 56;
      for (const header of document.querySelectorAll(
        '#wrtn-custom-global-header,[data-crack-ui-header="1"],[data-cmu-global-header="1"],' +
        '[data-crack-ui-room-top-bar="1"],[data-testid*="chat-header"],[data-testid*="room-header"],.chat-header,' +
        'main header,main .h-12.justify-between,header'
      )) {
        const rect = header.getBoundingClientRect();
        if (!header.closest(SIDEBAR + ',[role="dialog"],.wrtn-markdown,[data-message-group-id]') && rect.width >= innerWidth * .6 &&
            rect.top >= 0 && rect.top < 100 && rect.height >= 24 && rect.height <= 110) {
          bottom = Math.max(bottom, rect.bottom);
        }
      }
      button.style.top = `${bottom + 4}px`;
    }

    function show() {
      if (!button) {
        button = document.createElement('button');
        button.id = 'ccr-refresh';
        button.type = 'button';
        button.setAttribute('aria-label', '페이지 새로고침');
        button.title = '페이지 새로고침';
        button.innerHTML = '<span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M20 12a8 8 0 1 0-2.34 5.66" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          hide();
          location.reload();
        });
        button.addEventListener('focus', () => clearTimeout(timer));
        button.addEventListener('blur', () => { timer = setTimeout(hide, 5000); });
        document.body.append(button);
      }
      sync();
      clearTimeout(timer);
      timer = setTimeout(hide, 5000);
    }

    // passive TouchEvents는 브라우저의 세로 스크롤을 취소하지 않고 이동 거리를 읽는다.
    document.addEventListener('touchstart', event => {
      gesture = null;
      if (!available() || event.touches.length !== 1 || event.target.closest?.(excluded)) return;
      const touch = event.touches[0];
      gesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY, path: location.pathname };
    }, { passive: true, capture: true });
    document.addEventListener('touchmove', event => {
      if (event.touches.length !== 1 || (gesture && Math.abs(event.touches[0].clientX - gesture.x) > 60)) gesture = null;
    }, { passive: true, capture: true });
    document.addEventListener('touchend', event => {
      const start = gesture;
      gesture = null;
      if (!start || !available() || start.path !== location.pathname || event.touches.length) return;
      const touch = [...event.changedTouches].find(touch => touch.identifier === start.id);
      if (touch && touch.clientY - start.y >= 140 && Math.abs(touch.clientX - start.x) <= 60) show();
    }, { passive: true, capture: true });
    document.addEventListener('touchcancel', () => { gesture = null; }, { passive: true, capture: true });
    for (const query of [mobile, standalone, minimal]) query.addEventListener('change', sync);
    window.addEventListener('resize', sync);
    window.visualViewport?.addEventListener('resize', sync);
    document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); });
    return sync;
  }

  const syncMobileRefresh = installMobileRefresh();
  new MutationObserver(schedule).observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['aria-selected', 'data-state', 'href'],
  });
  window.addEventListener('popstate', schedule);
  window.navigation?.addEventListener('navigatesuccess', schedule);
  refresh();
})();
