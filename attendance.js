/* exported init */

const { Clutter, Gio, GLib, St } = imports.gi;

const PANEL_BAR = 86;
const MENU_BAR = 230;

const heldCallbacks = [];

function hold(fn) {
    heldCallbacks.push(fn);
    return fn;
}

function makeBar(trackClass) {
    const fill = new St.Widget({
        style_class: 'attendance-fill',
        x_expand: false,
        x_align: Clutter.ActorAlign.START,
        y_align: Clutter.ActorAlign.CENTER,
    });
    const track = new St.BoxLayout({ style_class: trackClass });
    track.add_child(fill);
    return { track, fill };
}

function setBarFill(fill, trackWidth, fraction) {
    const clamped = Math.max(0, Math.min(1, fraction || 0));
    let px = Math.round(trackWidth * clamped);
    if (clamped > 0 && px < 6)
        px = 6;
    if (px > trackWidth)
        px = trackWidth;
    fill.set_style(`width: ${px}px; min-width: ${px}px;`);
    fill.visible = px > 0;
}

function setFillLevel(fill, level) {
    fill.style_class = level === 'warning'
        ? 'attendance-fill attendance-fill-warning'
        : (level === 'critical' || level === 'error')
            ? 'attendance-fill attendance-fill-critical'
            : 'attendance-fill';
}
const ExtensionUtils = imports.misc.extensionUtils;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;

const FETCH_SECONDS = 60;
const TICK_SECONDS = 15;
const WARN_SECONDS = 90 * 60;
const CRIT_SECONDS = 45 * 60;
const LOCK_ROLE = 'xscreensaver lock button Indicator';

const AttendanceButton = GObject_register();

function GObject_register() {
    const { GObject } = imports.gi;
    return GObject.registerClass(
        class AttendanceButton extends PanelMenu.Button {
            _init() {
                super._init(1.0, 'Attendance 42');
                this._monthFraction = 0;
                this._badgeFraction = 0;

                this._box = new St.BoxLayout({ style_class: 'attendance-chip' });
                this._hoursCol = new St.BoxLayout({ vertical: true, style_class: 'attendance-hours-col' });
                this._hours = new St.Label({ text: '…', style_class: 'attendance-hours' });
                const panelBar = makeBar('attendance-track');
                this._barFill = panelBar.fill;
                this._hoursCol.add_child(this._hours);
                this._hoursCol.add_child(panelBar.track);
                this._badge = new St.Label({
                    text: '',
                    style_class: 'attendance-badge attendance-normal',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                this._box.add_child(this._hoursCol);
                this._box.add_child(this._badge);
                this.add_child(this._box);

                this._card = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'attendance-card' });
                this._kicker = new St.Label({ text: 'CE MOIS', style_class: 'attendance-kicker' });
                this._menuHours = new St.Label({ text: '…', style_class: 'attendance-menu-hours' });
                this._menuGoal = new St.Label({
                    text: '',
                    style_class: 'attendance-menu-goal',
                    y_align: Clutter.ActorAlign.END,
                });
                this._menuPercent = new St.Label({
                    text: '',
                    style_class: 'attendance-menu-percent',
                    x_align: Clutter.ActorAlign.END,
                    x_expand: true,
                });
                const hoursRow = new St.BoxLayout({ style_class: 'attendance-menu-row', x_expand: true });
                hoursRow.add_child(this._menuHours);
                hoursRow.add_child(this._menuGoal);
                hoursRow.add_child(this._menuPercent);
                const menuBar = makeBar('attendance-menu-track');
                this._menuFill = menuBar.fill;
                this._todayLine = new St.Label({ text: '', style_class: 'attendance-menu-line' });
                this._badgeKicker = new St.Label({ text: 'POINTAGE', style_class: 'attendance-kicker' });
                this._badgeLine = new St.Label({ text: '', style_class: 'attendance-menu-line' });
                const countBar = makeBar('attendance-count-track');
                this._countFill = countBar.fill;
                this._leftLine = new St.Label({ text: '', style_class: 'attendance-menu-meta' });
                this._card.add_child(this._kicker);
                this._card.add_child(hoursRow);
                this._card.add_child(menuBar.track);
                this._card.add_child(this._todayLine);
                this._card.add_child(this._badgeKicker);
                this._card.add_child(this._badgeLine);
                this._card.add_child(countBar.track);
                this._card.add_child(this._leftLine);

                const cardItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
                cardItem.add_child(this._card);
                this._warnItem = new PopupMenu.PopupMenuItem('', { reactive: false });
                this._openItem = new PopupMenu.PopupMenuItem('Ouvrir attendance');
                this.menu.addMenuItem(cardItem);
                this.menu.addMenuItem(this._warnItem);
                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                this.menu.addMenuItem(this._openItem);
                this._onOpen = hold(() => {
                    Gio.AppInfo.launch_default_for_uri('https://attendance.42lyon.fr/me', null);
                });
                this._openItem.connect('activate', this._onOpen);
                this._warnItem.visible = false;
                this._snapshot = null;
            }

            setSnapshot(snapshot) {
                this._snapshot = snapshot;
                this.refresh();
            }

            refresh() {
                const snapshot = this._snapshot;
                if (!snapshot || !snapshot.ok) {
                    this._hours.text = '…';
                    this._setBadge(snapshot && snapshot.error ? '!' : '…', 'attendance-critical');
                    this._setChip('critical');
                    this._monthFraction = 0;
                    this._badgeFraction = 0;
                    setFillLevel(this._countFill, 'critical');
                    this._menuHours.text = '…';
                    this._menuGoal.text = '';
                    this._menuPercent.text = '';
                    this._todayLine.text = snapshot && snapshot.error ? snapshot.error : 'Chargement…';
                    this._badgeLine.text = '';
                    this._leftLine.text = '';
                    this._warnItem.visible = false;
                    this._updateBars('critical');
                    return { level: 'error', remaining: null, expiresAt: null };
                }

                const pending = this._pendingText(snapshot);
                const remaining = this._remainingSeconds(snapshot);
                const level = this._level(snapshot, remaining);
                this._hours.text = snapshot.done || '—';
                this._menuHours.text = snapshot.done || '—';
                this._menuGoal.text = snapshot.todo ? `/ ${snapshot.todo}` : '';
                this._menuPercent.text = `${snapshot.percent} %`;
                this._todayLine.text = pending
                    ? `Aujourd'hui ${snapshot.today} · ${pending} en attente`
                    : `Aujourd'hui ${snapshot.today}`;
                this._badgeLine.text = this._badgeDetail(snapshot, remaining, level);
                this._leftLine.text = this._leftDetail(snapshot, remaining, level);
                this._monthFraction = Math.max(0, Math.min(1, (snapshot.percent || 0) / 100));
                this._badgeFraction = this._badgeFill(snapshot, remaining);
                this._setBadge(this._badgeText(snapshot, remaining, level), `attendance-${level === 'ok' ? 'normal' : level}`);
                this._setChip(level === 'ok' ? 'ok' : level);
                const warning = this._warningText(snapshot, remaining, level);
                this._warnItem.label.text = warning || '';
                this._warnItem.visible = Boolean(warning);
                this._updateBars(level);
                return { level, remaining, expiresAt: snapshot.expiresAt || null };
            }

            _badgeFill(snapshot, remaining) {
                if (snapshot.state !== 'active' || remaining === null || !snapshot.savedAt || !snapshot.expiresAt)
                    return snapshot.state === 'expired' ? 0 : 0;
                const total = (Date.parse(snapshot.expiresAt) - Date.parse(snapshot.savedAt)) / 1000;
                if (!Number.isFinite(total) || total <= 0)
                    return 0;
                return Math.max(0, Math.min(1, remaining / total));
            }

            _updateBars(level) {
                setBarFill(this._barFill, PANEL_BAR, this._monthFraction);
                setBarFill(this._menuFill, MENU_BAR, this._monthFraction);
                setBarFill(this._countFill, MENU_BAR, this._badgeFraction);
                setFillLevel(this._countFill, level);
            }

            _setChip(level) {
                this._box.style_class = level === 'ok' || level === 'normal'
                    ? 'attendance-chip'
                    : `attendance-chip attendance-chip-${level}`;
            }

            _pendingText(snapshot) {
                if (snapshot.state !== 'active' || !snapshot.savedAt)
                    return '';
                const elapsed = Date.now() - Date.parse(snapshot.savedAt);
                if (!Number.isFinite(elapsed) || elapsed < 60 * 1000)
                    return '';
                return formatRemaining(Math.round(elapsed / 1000));
            }

            _remainingSeconds(snapshot) {
                if (!snapshot.expiresAt)
                    return null;
                const expires = Date.parse(snapshot.expiresAt);
                if (Number.isNaN(expires))
                    return null;
                return Math.round((expires - Date.now()) / 1000);
            }

            _level(snapshot, remaining) {
                if (snapshot.state === 'expired' || (remaining !== null && remaining <= 0))
                    return 'critical';
                if (snapshot.state !== 'active' || remaining === null)
                    return 'ok';
                if (remaining <= CRIT_SECONDS)
                    return 'critical';
                if (remaining <= WARN_SECONDS)
                    return 'warning';
                return 'ok';
            }

            _badgeText(snapshot, remaining) {
                if (snapshot.state === 'none')
                    return 'badger';
                if (remaining === null || remaining <= 0 || snapshot.state === 'expired')
                    return 'BADGE';
                return formatRemaining(remaining);
            }

            _badgeDetail(snapshot, remaining, level) {
                if (snapshot.state === 'none')
                    return 'Pas de session. Va badger pour en démarrer une.';
                if (level === 'critical' && (remaining === null || remaining <= 0))
                    return `Session expirée depuis le pointage de ${snapshot.lastBadgeAt}.`;
                return `Va badger avant ${formatClock(snapshot.expiresAt)}.`;
            }

            _leftDetail(snapshot, remaining, level) {
                if (snapshot.state !== 'active' || remaining === null || remaining <= 0)
                    return snapshot.lastBadgeAt ? `Dernier pointage à ${snapshot.lastBadgeAt}.` : '';
                return `Il reste ${formatRemaining(remaining)}.`;
            }

            _warningText(snapshot, remaining, level) {
                if (snapshot.state === 'none')
                    return '';
                if (level === 'critical' && (remaining === null || remaining <= 0))
                    return "Le temps depuis le dernier pointage n'est pas enregistré.";
                if (level === 'critical')
                    return 'Moins de 45 minutes : va badger, sinon ce créneau est perdu.';
                if (level === 'warning')
                    return 'Moins d’1 h 30 avant de devoir badger.';
                return '';
            }

            _setBadge(text, style) {
                this._badge.text = text;
                this._badge.remove_style_class_name('attendance-normal');
                this._badge.remove_style_class_name('attendance-warning');
                this._badge.remove_style_class_name('attendance-critical');
                this._badge.add_style_class_name(style);
            }
        });
}

function formatClock(iso) {
    const ms = Date.parse(iso || '');
    if (Number.isNaN(ms))
        return '';
    const date = new Date(ms);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function formatRemaining(seconds) {
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours <= 0)
        return `${minutes} min`;
    if (rest === 0)
        return `${hours} h`;
    return `${hours} h ${String(rest).padStart(2, '0')}`;
}

var Extension = class Extension {
    constructor(uuid) {
        this._uuid = uuid;
        this._button = null;
        this._fetchTimer = 0;
        this._tickTimer = 0;
        this._fetching = false;
        this._noticeKey = null;
        this._proc = null;
        this._enabled = false;
    }

    enable() {
        this._enabled = true;
        this._button = new AttendanceButton();
        const position = lockPosition();
        Main.panel.addToStatusArea(this._uuid, this._button, position, 'right');
        this._onFetchTick = hold(() => {
            this._fetch();
            return GLib.SOURCE_CONTINUE;
        });
        this._onClockTick = hold(() => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        this._onFetched = hold((proc, result) => {
            this._fetching = false;
            if (!this._enabled || proc !== this._proc)
                return;
            this._proc = null;
            try {
                const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                if (stderr && stderr.trim())
                    log(`attendance: ${stderr.trim()}`);
                const line = (stdout || '').trim().split('\n').pop();
                this._apply(JSON.parse(line));
            } catch (error) {
                log(`attendance: ${error}`);
                this._apply({ ok: false, error: 'Réponse attendance illisible.' });
            }
        });
        this._fetch();
        this._fetchTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, FETCH_SECONDS, this._onFetchTick);
        this._tickTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SECONDS, this._onClockTick);
    }

    disable() {
        this._enabled = false;
        if (this._fetchTimer) {
            GLib.source_remove(this._fetchTimer);
            this._fetchTimer = 0;
        }
        if (this._tickTimer) {
            GLib.source_remove(this._tickTimer);
            this._tickTimer = 0;
        }
        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch (error) {
                log(`attendance: ${error}`);
            }
            this._proc = null;
        }
        if (this._button) {
            this._button.destroy();
            this._button = null;
        }
        this._onFetchTick = null;
        this._onClockTick = null;
        this._onFetched = null;
        this._fetching = false;
        heldCallbacks.length = 0;
    }

    _fetch() {
        if (this._fetching)
            return;
        this._fetching = true;
        const script = GLib.build_filenamev([ExtensionUtils.getCurrentExtension().path, 'attendance.py']);
        try {
            this._proc = Gio.Subprocess.new(
                ['/usr/bin/python3', script],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
        } catch (error) {
            this._fetching = false;
            log(`attendance: ${error}`);
            this._apply({ ok: false, error: 'Impossible de lire attendance.' });
            return;
        }
        this._proc.communicate_utf8_async(null, null, this._onFetched);
    }

    _tick() {
        if (!this._button || !this._button._snapshot || !this._button._snapshot.ok)
            return;
        const status = this._button.refresh();
        this._maybeNotify(status);
    }

    _apply(snapshot) {
        if (!this._button)
            return;
        const previous = this._button._snapshot && this._button._snapshot.expiresAt;
        if (snapshot.expiresAt !== previous)
            this._noticeKey = null;
        const status = this._button.setSnapshot(snapshot);
        this._maybeNotify(status);
    }

    _maybeNotify(status) {
        if (!status || !this._button || !this._button._snapshot || !this._button._snapshot.ok)
            return;
        const snapshot = this._button._snapshot;
        if (snapshot.state === 'none' || status.level === 'ok' || status.level === 'error')
            return;
        const key = `${snapshot.expiresAt || snapshot.lastBadgeAt || 'badge'}:${status.level}`;
        if (this._noticeKey === key)
            return;
        this._noticeKey = key;
        const title = status.level === 'critical' ? 'Badger maintenant' : 'Bientôt le pointage';
        let body;
        if (status.remaining !== null && status.remaining > 0) {
            body = `Plus que ${formatRemaining(status.remaining)} pour aller badger. Après ${formatClock(snapshot.expiresAt)}, le temps depuis le dernier pointage est perdu.`;
        } else {
            body = `La session a expiré. Le temps depuis ${snapshot.lastBadgeAt} n'est pas enregistré. Va badger.`;
        }
        Main.notify(title, body);
    }
}

function lockPosition() {
    const lock = Main.panel.statusArea[LOCK_ROLE];
    const rightBox = Main.panel._rightBox;
    if (lock && lock.container && lock.container.get_parent() === rightBox) {
        const index = rightBox.get_children().indexOf(lock.container);
        if (index >= 0)
            return index;
    }
    return 0;
}
