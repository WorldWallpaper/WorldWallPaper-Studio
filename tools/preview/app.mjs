import { APPS, PAGE_COUNT, SLOT_COUNT, iconHitbox, iconsForPreset, launcherCellRect, makeContext, moveIcon, pageAfterSwipe, slotRect } from './model.mjs';
import { bindGestures } from './gestures.mjs';

const byId = id => document.getElementById(id);
const screen = byId('screen');
const frame = byId('wallpaper');
const track = byId('page-track');
const deviceArea = byId('device-area');
const sceneChoice = byId('scene');
const pages = Array.from({ length: PAGE_COUNT }, (_, index) => iconsForPreset('stairs', index));
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const contextFields = ['hour', 'playing', 'bpm', 'accent', 'weather', 'intensity', 'temperature', 'wind', 'alert', 'layout'];

let dimensions = [393, 852];
let page = 0;
let mode = 'home';
let selected = null;
let snapping = false;
let scrollHook = false;
let trackPage = page;
let paused = false;
let scene;
let token;
let ready = false;
let loadTimer;
let contextRaf;
let errorCount = 0;
let dragGhost;
let draggedSlot;

function context() {
    const number = id => {
        const input = byId(id);
        const value = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : Number(input.defaultValue);
        return Math.max(Number(input.min), Math.min(Number(input.max), value));
    };
    const gravity = byId('gravity');
    const [gx, gy] = gravity.value.split(',').map(Number);
    return makeContext({
        roll: number('roll'), pitch: number('pitch'),
        gravityDeg: gravity.hidden ? number('roll') : Math.round(Math.atan2(gx, gy) * 180 / Math.PI),
        hour: number('hour') / 60, playing: byId('playing').checked, bpm: number('bpm'), accent: byId('accent').value,
        weather: byId('weather').value, intensity: number('intensity') / 100,
        temperature: number('temperature'), wind: number('wind'), alert: byId('alert').value, layout: byId('layout').checked,
    }, pages, page, dimensions);
}

function status(label, state = '') {
    const element = byId('stage-status');
    element.dataset.state = state;
    element.lastElementChild.textContent = label;
}

function log(name, detail = '', isError = false) {
    const list = byId('event-log');
    if (!isError && list.firstChild?.dataset.name === name && name === 'wwpUpdateContext') list.firstChild.remove();
    const row = document.createElement('li');
    row.dataset.name = name;
    if (isError) row.classList.add('event-error');
    const time = document.createElement('time');
    time.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const content = document.createElement('div');
    const title = document.createElement('code');
    title.textContent = name;
    content.append(title);
    if (detail) {
        const text = document.createElement('p');
        text.textContent = detail;
        content.append(text);
    }
    row.append(time, content);
    list.prepend(row);
    if (list.children.length > 60) list.lastChild.remove();
    if (isError) {
        byId('error-count').hidden = false;
        byId('error-count').textContent = ++errorCount;
        status('壁纸报错', 'error');
    }
}

function send(name, args, detail) {
    if (!ready) return;
    frame.contentWindow.postMessage({ token, name, args }, '*');
    if (detail !== undefined) log(name, detail);
}

function updateContext() {
    cancelAnimationFrame(contextRaf);
    const next = context();
    const minute = Number(byId('hour').value);
    const clock = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    byId('clock').textContent = clock;
    byId('hour-value').textContent = clock;
    byId('intensity-value').textContent = `${byId('intensity').value}%`;
    for (const key of ['roll','pitch']) byId(key+'-value').textContent = byId(key).value+'°';
    byId('context-json').textContent = JSON.stringify(next, null, 2);
    send('wwpUpdateContext', [next], `第 ${page + 1} 屏 · ${next.layout.rects.length} 个图标碰撞框`);
}

function isPaused() {
    return paused || document.hidden;
}

function updatePause() {
    const effectivePause = isPaused();
    send('wwpSetPaused', [effectivePause], effectivePause ? '暂停' : '运行');
    if (!effectivePause) sendTilt();
    byId('shake').disabled = effectivePause;
    byId('gravity').disabled = effectivePause;
    byId('pause').textContent = paused ? '继续' : '暂停';
    byId('pause').setAttribute('aria-pressed', String(paused));
    if (ready && !errorCount) status(effectivePause ? '已暂停' : '运行中', effectivePause ? 'idle' : 'ready');
}

function loadScene() {
    ready = false;
    scrollHook = false;
    token = null;
    clearTimeout(loadTimer);
    byId('clear-log').click();
    byId('hooks').replaceChildren();
    byId('shake').hidden = true;
    byId('gravity').hidden = true;
    byId('reload').disabled = false;
    byId('pause').disabled = !scene.url;
    byId('scene-meta').textContent = scene.kind === 'source' ? '源码预览' : 'WWPK 样本';
    byId('scene-type').textContent = scene.type;
    byId('cover').hidden = !scene.cover;
    byId('cover').style.backgroundImage = scene.cover ? `url(${scene.cover})` : '';
    if (!scene.url) {
        frame.src = 'about:blank';
        if (scene.error) log('读取壁纸失败', scene.error, true);
        else status('Android 原生场景 · 封面预览', 'idle');
        return;
    }

    token = crypto.randomUUID();
    status('正在载入壁纸');
    log('载入壁纸', scene.label);
    frame.src = `${scene.url}?run=${token}#${encodeURIComponent(JSON.stringify({ token, context: context() }))}`;
    loadTimer = setTimeout(() => {
        if (!errorCount) status('仍在载入壁纸', 'loading');
        log('壁纸载入较慢', '可以等待初始化完成，或重新载入。');
    }, 12000);
}

window.addEventListener('message', event => {
    const message = event.data;
    if (event.source !== frame.contentWindow || event.origin !== 'null' || !token || message?.token !== token) return;
    if (message.type === 'error' && typeof message.payload === 'string') {
        log('壁纸运行错误', message.payload.slice(0, 500), true);
    }
    if (message.type !== 'ready' || ready || !Array.isArray(message.payload)) return;
    clearTimeout(loadTimer);
    ready = true;
    scrollHook = message.payload.includes('wwpPageScroll');
    if (scrollHook) send('wwpPageScroll', [page, true]);
    byId('cover').hidden = true;
    byId('shake').hidden = !message.payload.includes('wwpShake');
    byId('gravity').hidden = !message.payload.includes('wwpGravity');
    if (!byId('gravity').hidden) sendGravity();
    for (const name of message.payload) {
        const row = document.createElement('li');
        row.textContent = name;
        byId('hooks').append(row);
    }
    log('桥接已连接', `${message.payload.length} 个回调`);
    updateContext();
    send('wwpSetInspectMode', [mode === 'inspect']);
    updatePause();
});

function resize() {
    const [width, height] = dimensions;
    const scale = Math.min(deviceArea.clientWidth / width, deviceArea.clientHeight / height, 1);
    byId('device').style.width = `${width * scale}px`;
    byId('device').style.height = `${height * scale}px`;
    screen.style.width = `${width}px`;
    screen.style.height = `${height}px`;
    screen.style.transform = `scale(${scale})`;
    screen.classList.toggle('landscape', width > height);
}

function position(element, [left, top, right, bottom]) {
    element.style.left = `${left * 100}%`;
    element.style.top = `${top * 100}%`;
    element.style.width = `${(right - left) * 100}%`;
    element.style.height = `${(bottom - top) * 100}%`;
}

function appBadge(id) {
    const app = APPS[id];
    const badge = document.createElement('span');
    badge.className = 'app-badge';
    badge.style.setProperty('--app-color', app.color);
    badge.textContent = app.mark;
    badge.setAttribute('aria-hidden', 'true');
    return badge;
}

function renderLauncher() {
    const editing = mode === 'edit';
    const inspect = mode === 'inspect';
    byId('launcher').hidden = inspect;
    byId('edit-controls').hidden = !editing;
    byId('gesture-help').textContent = {
        home: '拖动手机屏幕翻页，点击空白处与壁纸互动',
        edit: '点空格添加图标，拖动图标换位置',
        inspect: '点击或拖动与壁纸互动，滚轮或双指缩放',
    }[mode];
    screen.dataset.mode = mode;
    byId('page-number').value = `${page + 1} / ${PAGE_COUNT}`;
    byId('icon-count').value = `${Object.keys(pages[page]).length} 个`;
    byId('prev').disabled = !page || snapping || inspect;
    byId('next').disabled = page === PAGE_COUNT - 1 || snapping || inspect;
    byId('apply-preset').disabled = snapping || inspect;
    byId('selected-icon').value = APPS[pages[page][selected]]?.name ?? '未选中';
    for (const [id, disabled] of Object.entries({ 'remove-icon': false, 'icon-prev': !page, 'icon-next': page === PAGE_COUNT - 1 })) {
        byId(id).disabled = disabled || selected === null || snapping;
    }
    for (const button of document.querySelectorAll('[data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    for (const button of byId('pages').children) {
        button.disabled = snapping || inspect;
        button.setAttribute('aria-pressed', String(Number(button.dataset.page) === page));
    }
    for (const [index, dot] of [...byId('device-dots').children].entries()) dot.classList.toggle('active', page === index);

    for (const [index, shelf] of [...track.children].entries()) {
        shelf.inert = index !== page;
        const cells = [];
        for (let slot = 0; slot < SLOT_COUNT; slot++) {
            const id = pages[index][slot];
            if (!id && !editing) continue;
            const cell = document.createElement(editing ? 'button' : 'div');
            cell.className = `cell ${id ? 'occupied' : 'empty'}`;
            cell.dataset.slot = slot;
            const cellRect = id ? launcherCellRect(slot, dimensions) : slotRect(slot);
            position(cell, cellRect);
            if (id) {
                cell.append(appBadge(id));
                const label = document.createElement('span');
                label.className = 'app-name';
                label.textContent = APPS[id].name;
                cell.append(label);
                if (byId('hitboxes').checked) {
                    const box = document.createElement('i');
                    box.className = 'hitbox';
                    position(box, iconHitbox(cellRect));
                    cells.push(box);
                }
            } else {
                cell.setAttribute('aria-label', `第 ${Math.floor(slot / 4) + 1} 行第 ${slot % 4 + 1} 列空位`);
            }
            if (editing && index === page && slot === selected) cell.setAttribute('aria-pressed', 'true');
            cells.push(cell);
        }
        shelf.replaceChildren(...cells);
    }
}

function trackPosition(index, drag = 0) {
    return `translateX(${(-index + drag) * 100}%)`;
}

function settlePage(target) {
    if (snapping || mode === 'inspect') return;
    const direction = Math.sign(target - page);
    const destination = trackPosition(target);
    if (!direction && track.style.transform === destination) {
        if (scrollHook) send('wwpPageScroll', [page, true]);
        return;
    }
    snapping = true;
    renderLauncher();
    const animation = track.animate([{ transform: track.style.transform }, { transform: destination }], {
        duration: reducedMotion.matches ? 0 : 235, easing: 'cubic-bezier(.2,.7,.25,1)',
    });
    if (scrollHook) {
        const start = trackPage;
        const follow = () => {
            if (animation.playState !== 'running' && !animation.pending) return;
            const progress = animation.effect.getComputedTiming().progress ?? 0;
            send('wwpPageScroll', [start + (target - start) * progress, false]);
            requestAnimationFrame(follow);
        };
        requestAnimationFrame(follow);
    }
    animation.finished.then(() => {
        track.style.transform = destination;
        trackPage = target;
        if (scrollHook) send('wwpPageScroll', [target, true]);
        snapping = false;
        if (direction) {
            page = target;
            selected = null;
            updateContext();
            if (!scrollHook) send('wwpStepView', [direction], `${direction > 0 ? '+1' : '−1'} · 第 ${page + 1} 屏落位`);
        }
        renderLauncher();
    });
}

function selectSlot(slot) {
    if (!pages[page][slot]) {
        pages[page][slot] = byId('app-choice').value;
        updateContext();
    }
    selected = slot;
    renderLauncher();
    track.children[page].querySelector(`[data-slot="${slot}"]`)?.focus({ preventScroll: true });
}

function deleteIcon() {
    if (selected === null) return;
    delete pages[page][selected];
    selected = null;
    renderLauncher();
    updateContext();
    screen.focus({ preventScroll: true });
}

function moveToPage(target) {
    if (selected !== null && moveIcon(pages, page, selected, target, selected)) {
        selected = null;
        updateContext();
        settlePage(target);
    }
}

function clearDrag() {
    dragGhost?.remove();
    draggedSlot?.classList.remove('drag-origin');
    dragGhost = undefined;
    draggedSlot = undefined;
}

const cancelGesture = bindGestures(screen, {
    mode: () => mode,
    canStart: () => !snapping,
    hasIcon: slot => Boolean(pages[page][slot]),
    selectSlot,
    tap: ({ x, y }) => {
        if (x >= 0 && x <= 1 && y >= 0 && y <= 1) send('wwpTapAt', [x, y], `${x.toFixed(2)}, ${y.toFixed(2)}`);
    },
    inspectMove: ({ x, y }, dx, dy) => {
        const dpr = window.devicePixelRatio || 1;
        send('wwpOrbitDrag', [dx * dimensions[0] * dpr, dy * dimensions[1] * dpr]);
        if (x >= 0 && x <= 1 && y >= 0 && y <= 1) send('wwpPointerMove', [x, y]);
    },
    zoom: factor => send('wwpZoom', [factor]),
    dragPage(dx, dy) {
        let fraction = dx / screen.getBoundingClientRect().width;
        if (Math.abs(dx) <= Math.abs(dy) * 1.2) fraction = 0;
        if ((!page && fraction > 0) || (page === PAGE_COUNT - 1 && fraction < 0)) fraction *= 0.18;
        fraction = Math.max(-1, Math.min(1, fraction));
        trackPage = page - fraction;
        track.style.transform = trackPosition(page, fraction);
        if (scrollHook) send('wwpPageScroll', [trackPage, false]);
    },
    releasePage(dx, dy) {
        settlePage(pageAfterSwipe(page, PAGE_COUNT, screen.getBoundingClientRect().width, dx, dy));
    },
    dragIcon(slot, { x, y }) {
        if (!dragGhost) {
            draggedSlot = track.children[page].querySelector(`[data-slot="${slot}"]`);
            draggedSlot?.classList.add('drag-origin');
            dragGhost = appBadge(pages[page][slot]);
            dragGhost.classList.add('drag-ghost');
            screen.append(dragGhost);
        }
        dragGhost.style.left = `${x * 100}%`;
        dragGhost.style.top = `${y * 100}%`;
    },
    dropIcon(slot, { x, y }) {
        clearDrag();
        const target = Array.from({ length: SLOT_COUNT }, (_, index) => index).find(index => {
            const [left, top, right, bottom] = slotRect(index);
            return x >= left && x < right && y >= top && y < bottom;
        });
        if (target !== undefined && moveIcon(pages, page, slot, page, target)) {
            selected = target;
            renderLauncher();
            updateContext();
        }
    },
    cancel() {
        clearDrag();
        if (!snapping && trackPage !== page) settlePage(page);
    },
});

for (let index = 0; index < PAGE_COUNT; index++) {
    const button = document.createElement('button');
    button.dataset.page = index;
    button.textContent = index + 1;
    button.setAttribute('aria-label', `切换到第 ${index + 1} 屏`);
    button.addEventListener('click', () => settlePage(index));
    byId('pages').append(button);
    const shelf = document.createElement('div');
    shelf.className = 'shelf';
    shelf.style.left = `${index * 100}%`;
    track.append(shelf);
    byId('device-dots').append(document.createElement('i'));
}
track.style.transform = trackPosition(page);

for (const [key, app] of Object.entries(APPS)) byId('app-choice').append(new Option(app.name, key));
for (const tab of document.querySelectorAll('[data-panel]')) {
    tab.addEventListener('click', () => {
        for (const button of document.querySelectorAll('[data-panel]')) {
            button.setAttribute('aria-pressed', String(button === tab));
            byId(button.dataset.panel).hidden = button !== tab;
        }
    });
}
for (const button of document.querySelectorAll('[data-mode]')) {
    button.addEventListener('click', () => {
        cancelGesture();
        const wasInspect = mode === 'inspect';
        mode = button.dataset.mode;
        selected = null;
        renderLauncher();
        if (wasInspect !== (mode === 'inspect')) send('wwpSetInspectMode', [mode === 'inspect'], button.textContent);
    });
}

for (const id of contextFields) byId(id).addEventListener('input', () => {
    cancelAnimationFrame(contextRaf);
    contextRaf = requestAnimationFrame(updateContext);
});
for (const button of document.querySelectorAll('[data-hour]')) {
    button.addEventListener('click', () => { byId('hour').value = button.dataset.hour; updateContext(); });
}

byId('prev').addEventListener('click', () => settlePage(page - 1));
byId('next').addEventListener('click', () => settlePage(page + 1));
byId('icon-prev').addEventListener('click', () => moveToPage(page - 1));
byId('icon-next').addEventListener('click', () => moveToPage(page + 1));
byId('remove-icon').addEventListener('click', deleteIcon);
byId('hitboxes').addEventListener('change', renderLauncher);
byId('apply-preset').addEventListener('click', () => {
    pages[page] = iconsForPreset(byId('preset').value, page);
    selected = null;
    renderLauncher();
    updateContext();
});

track.addEventListener('click', event => {
    const cell = event.target.closest('button[data-slot]');
    if (event.detail === 0 && cell && !snapping) selectSlot(Number(cell.dataset.slot));
});
screen.addEventListener('keydown', event => {
    if (snapping || mode === 'inspect') return;
    if (event.key === 'Delete' && mode === 'edit') deleteIcon();
    else if (event.key === 'ArrowLeft' && page > 0) settlePage(page - 1);
    else if (event.key === 'ArrowRight' && page < PAGE_COUNT - 1) settlePage(page + 1);
    else return;
    event.preventDefault();
});

byId('clear-log').addEventListener('click', () => {
    byId('event-log').replaceChildren();
    byId('error-count').hidden = true;
    errorCount = 0;
    if (ready) status(isPaused() ? '已暂停' : '运行中', isPaused() ? 'idle' : 'ready');
});
byId('viewport').addEventListener('change', event => {
    cancelGesture();
    dimensions = event.target.value.split('x').map(Number);
    resize();
    renderLauncher();
    updateContext();
    log('屏幕尺寸', dimensions.join(' × '));
});
byId('shake').addEventListener('click', () => send('wwpShake', [], '模拟摇动'));
function sendGravity() {
    const picker = byId('gravity');
    send('wwpGravity', picker.value.split(',').map(Number), picker.selectedOptions[0].text);
    updateContext();
}
function sendTilt() {
    const {tiltX, tiltY, rollDeg, pitchDeg} = context().gyro;
    send('wwpGyro', [tiltX, tiltY, rollDeg, pitchDeg]);
}
for (const axis of ['roll','pitch']) byId(axis).addEventListener('input', () => {
    cancelAnimationFrame(contextRaf);
    contextRaf = requestAnimationFrame(() => { updateContext(); if (!isPaused()) sendTilt(); });
});
byId('gravity').addEventListener('change', sendGravity);
byId('pause').addEventListener('click', () => { paused = !paused; updatePause(); });
document.addEventListener('visibilitychange', updatePause);
new ResizeObserver(resize).observe(deviceArea);
byId('reload').addEventListener('click', loadScene);
renderLauncher();
updateContext();
resize();

try {
    const response = await fetch('/api/scenes' + location.search);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const catalog = await response.json();
    if (!catalog.length) throw new Error('请通过 --source 或 --package 指定壁纸。');
    sceneChoice.replaceChildren();
    for (const [kind, label] of [['source', '壁纸源码'], ['package', '已签名样本']]) {
        const group = document.createElement('optgroup');
        group.label = label;
        for (const item of catalog.filter(item => item.kind === kind)) {
            group.append(new Option(`${item.label} · ${kind === 'source' ? '源码' : '样本'}`, item.id));
        }
        if (group.children.length) sceneChoice.append(group);
    }
    const requested = new URLSearchParams(location.search).get('scene');
    if (requested && !catalog.some(item => item.id === requested)) throw new Error('所选交付已移动或删除，请刷新作品列表。');
    scene = catalog.find(item => item.id === requested) ?? catalog.find(item => item.kind === 'source' && item.label.startsWith('云端小猫')) ?? catalog.find(item => item.url) ?? catalog[0];
    sceneChoice.value = scene.id;
    sceneChoice.disabled = false;
    sceneChoice.addEventListener('change', () => { scene = catalog.find(item => item.id === sceneChoice.value); loadScene(); });
    loadScene();
} catch (error) {
    sceneChoice.options[0].textContent = '无法读取壁纸';
    status('无法读取壁纸', 'error');
    log('目录加载失败', error.message, true);
}
