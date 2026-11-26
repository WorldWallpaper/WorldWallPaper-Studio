(() => {
    const needsCors = value => {
        const s = String(value ?? '').trim();
        return Boolean(s) && !/^(?:data|blob|javascript|about):/i.test(s);
    };
    for (const Proto of [window.HTMLImageElement?.prototype, window.HTMLMediaElement?.prototype]) {
        const desc = Proto && Object.getOwnPropertyDescriptor(Proto, 'src');
        if (desc?.set) {
            Object.defineProperty(Proto, 'src', {
                ...desc,
                set(value) {
                    if (!this.hasAttribute('crossorigin') && needsCors(value)) {
                        this.setAttribute('crossorigin', 'anonymous');
                    }
                    return desc.set.call(this, value);
                },
            });
        }
    }
    const origSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
        if ((this instanceof HTMLImageElement || this instanceof HTMLMediaElement) &&
            String(name).toLowerCase() === 'src' &&
            !this.hasAttribute('crossorigin') && needsCors(value)) {
            origSetAttribute.call(this, 'crossorigin', 'anonymous');
        }
        return origSetAttribute.call(this, name, value);
    };
    const upgradeTag = node => {
        if ((node instanceof HTMLImageElement || node instanceof HTMLMediaElement) &&
            !node.hasAttribute('crossorigin') && needsCors(node.getAttribute('src'))) {
            const cur = node.getAttribute('src');
            origSetAttribute.call(node, 'crossorigin', 'anonymous');
            origSetAttribute.call(node, 'src', cur);
        }
    };
    if (document.documentElement) {
        new MutationObserver(records => {
            for (const rec of records) {
                for (const node of rec.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    upgradeTag(node);
                    node.querySelectorAll?.('img[src],video[src],audio[src]').forEach(upgradeTag);
                }
            }
        }).observe(document.documentElement, { childList: true, subtree: true });
    }

    let initial;
    try {
        initial = JSON.parse(decodeURIComponent(location.hash.slice(1)));
    } catch {
        return;
    }
    if (!initial?.token || window.parent === window) return;

    const origin = location.origin;
    const send = (type, payload) => window.parent.postMessage({ token: initial.token, type, payload }, origin);
    const handlers = ['wwpUpdateContext', 'wwpStepView', 'wwpPageScroll', 'wwpTapAt', 'wwpPointerMove', 'wwpOrbitDrag',
        'wwpDrag', 'wwpZoom', 'wwpSetInspectMode', 'wwpSetPaused', 'wwpResize', 'wwpChooseView', 'wwpShake', 'wwpGravity', 'wwpGyro'];

    window.WwpHost = { getInitialContextJson: () => JSON.stringify(window.__wwpPendingContext) };
    window.__wwpPendingContext = initial.context;

    function invoke(name, args) {
        try {
            if (name === 'wwpUpdateContext') window.__wwpPendingContext = args[0];
            let hook = window[name];
            if (typeof hook !== 'function' && name === 'wwpTapAt') {
                hook = window.wwpStepView;
                args = [1];
            }
            if (typeof hook !== 'function' && name === 'wwpOrbitDrag') hook = window.wwpDrag;
            if (typeof hook === 'function') hook.apply(window, args);
            if (name === 'wwpSetPaused') window.wwpSetHomeVisible?.(!args[0]);
        } catch (error) {
            send('error', `${name} · ${error.message ?? error}`);
        }
    }

    window.addEventListener('message', event => {
        const { token, name, args } = event.data ?? {};
        if (event.source === window.parent && event.origin === origin && token === initial.token &&
            handlers.includes(name) && Array.isArray(args)) invoke(name, args);
    });

    window.addEventListener('error', event => {
        const asset = event.target?.src || event.target?.href;
        send('error', event.message || (asset ? `资源加载失败 · ${asset}` : '壁纸运行错误'));
    }, true);
    window.addEventListener('unhandledrejection', event => send('error', String(event.reason)));

    const resize = () => {
        const dpr = window.devicePixelRatio || 1;
        invoke('wwpResize', [Math.round(innerWidth * dpr), Math.round(innerHeight * dpr)]);
    };
    window.addEventListener('resize', resize);
    window.addEventListener('load', () => {
        resize();
        invoke('wwpChooseView', [0]);
        window.wwpSetHomeVisible?.(true);
        send('ready', handlers.filter(name => typeof window[name] === 'function'));
    }, { once: true });
})();
