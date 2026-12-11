const St = imports.gi.St;
const Gio = imports.gi.Gio;

const ExtensionUtils = imports.misc.extensionUtils;
const Me = ExtensionUtils.getCurrentExtension();
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
const PanelMenu = imports.ui.panelMenu;
const Attendance = Me.imports.attendance;

let debounceTimeout = null;

class Extension {
    constructor() {
        this._indicator = null;
        this._attendance = null;
    }

    enable() {
        log(`enabling ${Me.metadata.name}`);

        let indicatorName = `${Me.metadata.name} Indicator`;

        this._indicator = new PanelMenu.Button(0.0, indicatorName, false);

        let icon = new St.Icon({
            gicon: new Gio.ThemedIcon({name: 'system-lock-screen-symbolic'}),
            style_class: 'system-status-icon'
        });
        this._indicator.add_child(icon);
        this._indicator.connect('button-press-event', _lock);

        Main.panel.addToStatusArea(indicatorName, this._indicator);

        this._attendance = new Attendance.Extension('attendance@acampion');
        this._attendance.enable();
    }

    disable() {
        log(`disabling ${Me.metadata.name}`);

        if (this._attendance) {
            this._attendance.disable();
            this._attendance = null;
        }

        this._indicator.destroy();
        this._indicator = null;
    }
}

function _lock() {
    if (debounceTimeout === null) {
        debounceTimeout = Mainloop.timeout_add(420, function() {
        debounceTimeout = null;
/*	let proc = Gio.Subprocess.new(['xscreensaver-command', '-lock'], 0); */
	let proc = Gio.Subprocess.new(['/usr/share/42/ft_lock'], 0);
	proc.wait_async(null, null);
        return false;
        });
    }

}

function init() {
    log(`initializing ${Me.metadata.name}`);
    
    return new Extension();
}
