import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';

const NOTIF_MIN_TOP_MARGIN_FRACTION = 0.1;
const SWITCH_USER_MARGIN = 24;

export const WackLayout = GObject.registerClass(
class WackLayout extends Clutter.LayoutManager {
    _init(extension, stack, notifications, switchUserButton, messageContainer = null, extras = null) {
        super._init();
        this._extension = extension;
        this._stack = stack;
        this._notifications = notifications;
        this._switchUserButton = switchUserButton;
        this._messageContainer = messageContainer;
        // GNOME 51 moved the switch-user button into _bottomButtonGroup and
        // added _authIndicatorButton. Both are direct children of the main box
        // and have to be allocated here. Older shells pass neither.
        this._bottomButtonGroup = extras?.bottomButtonGroup ?? null;
        this._authIndicatorButton = extras?.authIndicatorButton ?? null;
        if (this._bottomButtonGroup && switchUserButton?.get_parent?.() === this._bottomButtonGroup)
            this._switchUserButton = null;
    }

    _allocateChrome(actor, box, atEnd) {
        if (!actor?.visible)
            return;

        const [, , natWidth, natHeight] = actor.get_preferred_size();
        const chromeBox = new Clutter.ActorBox();
        const isRTL = actor.get_text_direction() === Clutter.TextDirection.RTL;
        const onEnd = atEnd ? !isRTL : isRTL;
        chromeBox.x1 = onEnd
            ? box.x2 - natWidth - SWITCH_USER_MARGIN
            : box.x1 + SWITCH_USER_MARGIN;
        chromeBox.y1 = box.y2 - natHeight - SWITCH_USER_MARGIN;
        chromeBox.x2 = chromeBox.x1 + natWidth;
        chromeBox.y2 = chromeBox.y1 + natHeight;
        actor.allocate(chromeBox);
    }

    vfunc_get_preferred_width(_container, forHeight) {
        return this._stack.get_preferred_width(forHeight);
    }

    vfunc_get_preferred_height(_container, forWidth) {
        return this._stack.get_preferred_height(forWidth);
    }

    vfunc_allocate(container, box) {
        const [width, height] = box.get_size();
        
        const [, , stackWidth, stackHeight] = this._stack.get_preferred_size();
        const [, , notifWidth, notifHeight] = this._notifications.get_preferred_size();

        // Allocate notifications with independent width to prevent auth prompt stretching
        const notifBox = new Clutter.ActorBox();
        const maxNotifHeight = Math.min(notifHeight, height - (height * NOTIF_MIN_TOP_MARGIN_FRACTION) - stackHeight);
        
        notifBox.x1 = Math.floor((width - notifWidth) / 2.0);
        notifBox.y1 = height - maxNotifHeight;
        notifBox.x2 = notifBox.x1 + notifWidth;
        notifBox.y2 = notifBox.y1 + maxNotifHeight;
        this._notifications.allocate(notifBox);

        // Allocate authentication prompt stack
        const stackBox = new Clutter.ActorBox();
        let stackY;

        // Avatar, name and password row sit in the lower portion, under the
        // clock, the way the Sonoma lock screen places the user tile.
        const bottomGap = Math.round(height * 0.07);
        const clockSafe = Math.round(height * 0.42);
        const aboveNotifs = height - maxNotifHeight - stackHeight - 12;
        stackY = Math.max(clockSafe, Math.min(height - stackHeight - bottomGap, aboveNotifs));

        stackBox.x1 = Math.floor((width - stackWidth) / 2.0);
        stackBox.y1 = stackY;
        stackBox.x2 = stackBox.x1 + stackWidth;
        stackBox.y2 = stackY + stackHeight;
        this._stack.allocate(stackBox);

        if (this._messageContainer && this._messageContainer.visible) {
            let msgW = this._extension._lockscreenMessageWidth ?? 0;
            let msgH = this._extension._lockscreenMessageHeight ?? 0;

            if (msgW <= 0 || msgH <= 0) {
                if (this._extension._messageManager) {
                    this._extension._messageManager.syncLayout();
                }
                msgW = this._extension._lockscreenMessageWidth ?? 0;
                msgH = this._extension._lockscreenMessageHeight ?? 0;
            }

            if (msgW > 0 && msgH > 0) {
                const msgBox = new Clutter.ActorBox();

                msgBox.x1 = Math.floor((width - msgW) / 2.0);
                msgBox.y1 = Math.min(stackY + stackHeight + 12, height - msgH - 8);
                msgBox.x2 = msgBox.x1 + msgW;
                msgBox.y2 = msgBox.y1 + msgH;

                this._messageContainer.allocate(msgBox);
            }
        }

        // Switch User is a direct child through GNOME 50. On 51 it lives in the
        // bottom group, which is allocated instead (see _init).
        this._allocateChrome(this._switchUserButton, box, true);
        this._allocateChrome(this._bottomButtonGroup, box, true);
        this._allocateChrome(this._authIndicatorButton, box, false);
    }
});
