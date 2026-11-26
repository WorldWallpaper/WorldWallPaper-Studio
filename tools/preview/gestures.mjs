export function bindGestures(screen, actions) {
    const pointers = new Map();
    let gesture;

    function point(event) {
        const bounds = screen.getBoundingClientRect();
        return {
            x: (event.clientX - bounds.left) / bounds.width,
            y: (event.clientY - bounds.top) / bounds.height,
            clientX: event.clientX, clientY: event.clientY,
        };
    }

    function pinchDistance() {
        const [a, b] = pointers.values();
        return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    }

    function cancel() {
        gesture = undefined;
        for (const id of pointers.keys()) {
            if (screen.hasPointerCapture(id)) screen.releasePointerCapture(id);
        }
        pointers.clear();
        actions.cancel();
    }

    screen.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !actions.canStart() || (pointers.size && actions.mode() !== 'inspect') || pointers.size >= 2) return;
        const current = point(event);
        const element = event.target.closest('[data-slot]');
        pointers.set(event.pointerId, current);
        screen.setPointerCapture(event.pointerId);
        if (pointers.size === 1) {
            screen.focus({ preventScroll: true });
            gesture = {
                mode: actions.mode(), start: current, last: current, moved: false, pinched: false,
                slot: element ? Number(element.dataset.slot) : null,
            };
        } else {
            gesture.pinched = true;
            gesture.distance = pinchDistance();
        }
    });

    screen.addEventListener('pointermove', event => {
        if (!gesture || !pointers.has(event.pointerId)) return;
        const next = point(event);
        pointers.set(event.pointerId, next);
        if (pointers.size === 2) {
            const distance = pinchDistance();
            if (gesture.distance > 0 && distance > 0) actions.zoom(distance / gesture.distance);
            gesture.distance = distance;
            return;
        }
        if (gesture.pinched) return;
        const { start, last, mode, slot } = gesture;
        const dx = next.clientX - start.clientX;
        const dy = next.clientY - start.clientY;
        const wasMoving = gesture.moved;
        gesture.moved ||= Math.hypot(dx, dy) >= 7;
        if (mode === 'inspect' && gesture.moved) {
            const prior = wasMoving ? last : start;
            actions.inspectMove(next, next.x - prior.x, next.y - prior.y);
        } else if (mode === 'edit' && slot !== null && actions.hasIcon(slot) && gesture.moved) {
            actions.dragIcon(slot, next);
        } else if (mode !== 'inspect' && gesture.moved) {
            actions.dragPage(dx, dy);
        }
        gesture.last = next;
    });

    screen.addEventListener('pointerup', event => {
        if (!gesture || !pointers.delete(event.pointerId) || pointers.size) return;
        const finished = gesture;
        gesture = undefined;
        if (finished.pinched) return;
        const next = point(event);
        const dx = next.clientX - finished.start.clientX;
        const dy = next.clientY - finished.start.clientY;
        if (finished.moved || Math.hypot(dx, dy) >= 7) {
            if (finished.mode === 'edit' && finished.slot !== null && actions.hasIcon(finished.slot)) {
                actions.dropIcon(finished.slot, next);
            } else if (finished.mode !== 'inspect') {
                actions.releasePage(dx, dy);
            }
        } else if (finished.mode === 'edit' && finished.slot !== null) {
            actions.selectSlot(finished.slot);
        } else if (finished.mode === 'inspect' || finished.slot === null) {
            actions.tap(next);
        }
    });

    for (const eventName of ['pointercancel', 'lostpointercapture']) {
        screen.addEventListener(eventName, event => { if (pointers.has(event.pointerId)) cancel(); });
    }
    screen.addEventListener('wheel', event => {
        if (actions.mode() !== 'inspect') return;
        event.preventDefault();
        const delta = Math.max(-180, Math.min(180, event.deltaY));
        actions.zoom(Math.exp(-delta * 0.003));
    }, { passive: false });
    return cancel;
}
