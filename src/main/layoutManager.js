import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import { CUPERTINO_PROMPT_VERTICAL_FRACTION } from './constants.js';

const NOTIF_MIN_TOP_MARGIN_FRACTION = 0.1;
const MESSAGE_PROMPT_GAP = 48;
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

        if (this._extension._lockscreenMode === 'cupertino') {
            // Anchor well height to allocation or preferred size with stack fallback
            const restPrompt = this._extension._cupertinoRestPrompt;
            const userWell = restPrompt?._userWell;
            
            let wellH = userWell?.get_height() ?? 0;
            if (wellH === 0) {
                const [, , , preferredH] = userWell ? userWell.get_preferred_size() : [0, 0, 0, 0];
                wellH = preferredH > 0 ? preferredH : stackHeight;
            }

            const anchorH = Math.floor(wellH * 1.3);
            stackY = Math.floor(height * CUPERTINO_PROMPT_VERTICAL_FRACTION) - anchorH;
        } else {
            stackY = Math.min(
                Math.floor(height / 3.0),
                height - stackHeight - maxNotifHeight
            );
        }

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
                msgBox.y1 = stackY - MESSAGE_PROMPT_GAP - msgH;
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
