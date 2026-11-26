export const PAGE_COUNT = 3;
export const SLOT_COUNT = 24;
const COLUMNS = 4;
const ROWS = SLOT_COUNT / COLUMNS;

export const APPS = {
    camera: { name: '相机', mark: '◉', color: '#4e5160' },
    music: { name: '音乐', mark: '♫', color: '#b83f6d' },
    weather: { name: '天气', mark: '☼', color: '#17649c' },
    maps: { name: '地图', mark: '◆', color: '#2e8368' },
    clock: { name: '时钟', mark: '◷', color: '#292936' },
    gallery: { name: '相册', mark: '✿', color: '#aa5243' },
    notes: { name: '便签', mark: '≡', color: '#976312' },
    settings: { name: '设置', mark: '✳', color: '#5a6681' },
};

const presets = {
    stairs: [
        { 4: 'weather', 9: 'music', 14: 'camera', 19: 'gallery' },
        { 5: 'clock', 10: 'maps', 12: 'camera', 17: 'gallery', 22: 'notes' },
        { 6: 'notes', 8: 'maps', 13: 'settings', 18: 'music' },
    ],
    grid: [
        { 0: 'camera', 1: 'music', 2: 'weather', 3: 'maps', 4: 'clock', 5: 'gallery', 6: 'notes', 7: 'settings' },
        { 8: 'camera', 9: 'gallery', 10: 'music', 11: 'clock', 12: 'weather', 13: 'maps', 14: 'settings', 15: 'notes' },
        { 16: 'maps', 17: 'clock', 18: 'notes', 19: 'settings' },
    ],
    empty: [{}, {}, {}],
};

export function iconsForPreset(preset, pageIndex) {
    return { ...presets[preset][pageIndex] };
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function pageAfterSwipe(page, count, width, dx, dy) {
    if (Math.abs(dx) < clamp(width * 0.16, 38, 92) || Math.abs(dx) <= Math.abs(dy) * 1.2) return page;
    return clamp(page - Math.sign(dx), 0, count - 1);
}

export function slotRect(slot) {
    const width = 0.9 / COLUMNS;
    const height = 0.72 / ROWS;
    const left = 0.05 + (slot % COLUMNS) * width;
    const top = 0.135 + Math.floor(slot / COLUMNS) * height;
    return [left, top, left + width, top + height];
}

export function iconHitbox([left, top, right, bottom]) {
    const width = right - left;
    const height = bottom - top;
    return [left + width * 0.18, top + height * 0.09, right - width * 0.18, bottom - height * 0.29];
}

export function launcherCellRect(slot, [width, height]) {
    const [left, top, right, bottom] = slotRect(slot);
    const inset = Math.max(0, (right - left - (bottom - top) * height / width * 0.95) / 2);
    return [left + inset, top, right - inset, bottom];
}

export function moveIcon(pages, fromPage, fromSlot, toPage, toSlot) {
    const source = pages[fromPage];
    const destination = pages[toPage];
    if (!source?.[fromSlot] || !destination || toSlot < 0 || toSlot >= SLOT_COUNT ||
        (fromPage === toPage && fromSlot === toSlot)) return false;
    const previous = destination[toSlot];
    destination[toSlot] = source[fromSlot];
    if (previous) source[fromSlot] = previous;
    else delete source[fromSlot];
    return true;
}

export function timeContext(hour) {
    const h = ((hour % 24) + 24) % 24;
    const elevation = Math.cos(((h - 12.5) / 12) * Math.PI);
    const light = clamp((elevation + 0.18) / 0.54, 0, 1);
    const gaussian = (center, width) => Math.exp(-(((h - center) / width) ** 2));
    const phase = h >= 5.25 && h <= 7.5 ? 'dawn' : h > 7.5 && h <= 16.5 ? 'day'
        : h > 16.5 && h <= 18.5 ? 'golden' : h > 18.5 && h <= 20 ? 'dusk' : 'night';
    const round = (value, factor) => Math.trunc(value * factor) / factor;
    return {
        enabled: true, hour: round(h, 100), phase, sunElevation: round(elevation, 1000),
        dayFactor: round(light * light * (3 - 2 * light), 1000),
        warmth: round(clamp(0.85 * gaussian(6.4, 1.05) + gaussian(18.2, 1.25), 0, 1), 1000),
    };
}

const ALERT_LABELS = { blue: '蓝色', yellow: '黄色', orange: '橙色', red: '红色' };

export function makeContext(inputs, pages, pageIndex, viewport) {
    const label = ALERT_LABELS[inputs.alert];
    const rects = inputs.layout
        ? Object.keys(pages[pageIndex]).map(slot => iconHitbox(launcherCellRect(Number(slot), viewport))) : [];
    return {
        version: 1, simulated: true, time: timeContext(inputs.hour),
        gyro: { enabled:true, tiltX:(inputs.roll || 0) / 35, tiltY:(inputs.pitch || 0) / 30,
            rollDeg:inputs.roll || 0, pitchDeg:inputs.pitch || 0, gravityDeg:inputs.gravityDeg ?? inputs.roll ?? 0 },
        media: {
            enabled: true, playing: inputs.playing, title: inputs.playing ? '模拟播放' : '',
            artist: inputs.playing ? 'WorldWallpaper' : '', packageName: '',
            coverDataUri: '', accentHex: inputs.accent, beatBpm: inputs.bpm,
        },
        weather: {
            enabled: inputs.weather !== 'off', code: inputs.weather === 'off' ? 'clear' : inputs.weather,
            intensity: inputs.weather === 'off' ? 0 : inputs.intensity, tempC: inputs.temperature, windSpeed: inputs.wind,
        },
        alert: { active: Boolean(label), level: inputs.alert, type: label ? 'storm' : '', title: label ? `${label}预警` : '' },
        layout: { enabled: inputs.layout, pageIndex, rects },
    };
}
