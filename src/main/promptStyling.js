import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { _log, _logError } from './mainUtils.js';
import {
    getChromeAlpha,
    getHintTextStyle,
    getPromptDimVeilAlpha,
    getAcrylicChipBackground,
} from './colorUtils.js';
import { createKawaseBlurEffect } from './kawaseBlurEffect.js';
import { PROMPT_BLUR_RADIUS } from './constants.js';

const GLASS_CORNER_RADIUS = 999;
const GLASS_MIN_HEIGHT = 44;
const GLASS_FONT_PX = 15;
const GLASS_SIDE = 44;
const TONAL_BLUR_RADIUS = 36;

// Keep sampled tints translucent so the Kawase frost (or the wallpaper)
// stays visible. Bright-hue acrylic samples otherwise land around 0.55–0.75.
function softenGlassTint(colorString) {
    const match = /rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/.exec(colorString ?? '');
    if (!match)
        return 'rgba(255, 255, 255, 0.22)';
    const alpha = Math.min(parseFloat(match[4]), 0.24);
    return `rgba(${match[1]}, ${match[2]}, ${match[3]}, ${alpha.toFixed(3)})`;
}

function glassMetrics() {
    return ` min-height: ${GLASS_MIN_HEIGHT}px !important; font-size: ${GLASS_FONT_PX}px !important; padding: 10px 22px !important;`;
}

function glassChrome(isFocused) {
    const border = isFocused ? 'rgba(255, 255, 255, 0.9)' : 'rgba(255, 255, 255, 0.62)';
    const shadow = isFocused
        ? '0 0 0 1px rgba(255, 255, 255, 0.28), 0 10px 28px rgba(0, 0, 0, 0.28)'
        : '0 8px 24px rgba(0, 0, 0, 0.22)';
    return ` border: 1px solid ${border} !important; border-radius: ${GLASS_CORNER_RADIUS}px !important; box-shadow: ${shadow} !important;`;
}

function sideButtonStyle(tint) {
    const fill = tint || 'rgba(255, 255, 255, 0.22)';
    return `background-color: ${fill} !important; border-radius: 999px !important; border: 1px solid rgba(255, 255, 255, 0.62) !important; color: rgba(255, 255, 255, 0.95) !important; min-width: ${GLASS_SIDE}px; min-height: ${GLASS_SIDE}px; width: ${GLASS_SIDE}px; height: ${GLASS_SIDE}px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22) !important;`;
}

export class PromptStyling {
    constructor(extension) {
        this._extension = extension;
        this.cursorBlinkTimeoutId = null;
        this.lastWellH = undefined;
        this.lastYCenterFraction = undefined;
        this.lastPromptBounds = null;
        this._lastPromptColor = null;
        this._lastClockAlpha = null;
        this._entryFocusIdleId = null;
        this._blurLive = false;
    }

    findPromptEntry(actor) {
        if (!actor)
            return null;

        if (actor.has_style_class_name && actor.has_style_class_name('login-dialog-prompt-entry')) {
            return actor;
        }

        if (!actor.get_children)
            return null;

        for (const child of actor.get_children()) {
            const match = this.findPromptEntry(child);
            if (match)
                return match;
        }

        return null;
    }

    startCursorBlink() {
        this.stopCursorBlink();

        const dialog = this._extension._dialog;
        if (!dialog) return;

        const authPrompt = dialog._authPrompt ||
            (dialog._promptBox ? dialog._promptBox._authPrompt : null);
        const entry = this.findPromptEntry(authPrompt);
        const shouldBlink = (this._extension._cursorBlink !== false);

        if (entry && entry.clutter_text) {
            entry.clutter_text.cursor_blink = shouldBlink;
            entry.clutter_text.cursor_visible = true;
        }

        if (!shouldBlink)
            return;

        let visible = true;
        this.cursorBlinkTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            const currentDialog = this._extension._dialog;
            if (!currentDialog || !this._extension._promptActive) {
                this.cursorBlinkTimeoutId = null;
                return GLib.SOURCE_REMOVE;
            }

            const currentAuthPrompt = currentDialog._authPrompt ||
                (currentDialog._promptBox ? currentDialog._promptBox._authPrompt : null);
            if (!currentAuthPrompt) {
                return GLib.SOURCE_CONTINUE;
            }

            const currentEntry = this.findPromptEntry(currentAuthPrompt);
            if (!currentEntry || !currentEntry.clutter_text) {
                return GLib.SOURCE_CONTINUE;
            }

            const keyFocus = global.stage ? global.stage.key_focus : null;
            const hasFocus = currentEntry.has_focus ||
                keyFocus === currentEntry ||
                keyFocus === currentEntry.clutter_text ||
                (typeof currentEntry.clutter_text.has_key_focus === 'function' && currentEntry.clutter_text.has_key_focus());

            if (!hasFocus) {
                visible = false;
                currentEntry.clutter_text.cursor_visible = false;
                return GLib.SOURCE_CONTINUE;
            }

            visible = !visible;
            currentEntry.clutter_text.cursor_visible = visible;
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this.cursorBlinkTimeoutId, '[WACK] UserLockscreen.cursorBlink');
    }

    /**
     * Width of the password card in stage pixels.
     * Min/max follow the monitor. Between them the card grows with the
     * rendered password (bullet width only — the secret is never read) and
     * shrinks again when characters are removed.
     */
    _promptWidthLimits(span) {
        const margin = Math.max(32, span * 0.06);
        // Empty-field floor stays a card, not a tiny pill, but is short enough
        // that a normal password still has room to grow.
        const avail = Math.max(280, span - margin * 2);
        // The pill itself, not the row. Side buttons sit outside it.
        const minWidth = Math.round(Math.min(avail * 0.7, Math.max(280, Math.min(span * 0.28, 380))));
        const maxWidth = Math.round(Math.min(avail * 0.78, Math.max(minWidth + 80, Math.min(span * 0.46, 560))));
        return { minWidth, maxWidth };
    }

    // Preferred width of the hidden text actor. This is the on-screen bullet
    // run, not the password string.
    _typedWidth(entry) {
        const text = entry?.clutter_text;
        if (!text?.get_preferred_width)
            return 0;
        try {
            const [, nat] = text.get_preferred_width(-1);
            return Math.max(0, nat || 0);
        } catch (_e) {
            return 0;
        }
    }

    _watchPasswordLength(entry) {
        if (!entry)
            return;
        if (!entry._wackLengthWatch) {
            entry._wackLengthWatch = true;
            // Measure after the character lands. The handler does not read the
            // password; it only remeasures the text actor's preferred width.
            entry.connectObject('key-press-event', () => {
                if (this._widthIdleId)
                    return Clutter.EVENT_PROPAGATE;
                this._widthIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._widthIdleId = 0;
                    if (this._extension?._isActive)
                        this.syncPromptCardWidth();
                    return GLib.SOURCE_REMOVE;
                });
                return Clutter.EVENT_PROPAGATE;
            }, this);
        }
        const text = entry.clutter_text;
        if (text && !text._wackLengthWatch) {
            text._wackLengthWatch = true;
            text.connectObject('notify::text', () => this.syncPromptCardWidth(), this);
        }
    }

    _pinPromptChrome(authPrompt, entry) {
        const area = entry?.get_parent?.() ?? null;
        const well = authPrompt?._defaultButtonWell
            ?? area?.get_children?.().find(child =>
                child !== entry && (
                    child.has_style_class_name?.('login-dialog-default-button-well') ||
                    child.has_style_class_name?.('next-button')
                ));

        // The password row must pack to its contents. Expanding the entry
        // area made the pill stay narrow while the '?' was pushed to the end.
        const mainBox = authPrompt?._mainBox;
        if (mainBox) {
            mainBox.x_expand = false;
            mainBox.x_align = Clutter.ActorAlign.CENTER;
            mainBox.y_align = Clutter.ActorAlign.CENTER;
        }
        if (authPrompt?._authListTitle)
            authPrompt._authListTitle.x_expand = false;
        for (const actor of [area, entry]) {
            if (!actor)
                continue;
            actor.x_expand = false;
            actor.x_align = Clutter.ActorAlign.CENTER;
            actor.y_align = Clutter.ActorAlign.CENTER;
        }
        if (well)
            well.hide();
    }

    _ensureBackButton(authPrompt, entry) {
        const box = authPrompt?._mainBox;
        if (!box)
            return null;
        if (authPrompt.cancelButton)
            authPrompt.cancelButton.hide();
        if (authPrompt._wackBackButton)
            return authPrompt._wackBackButton;
        const button = new St.Button({
            style_class: 'wack-password-side-button',
            icon_name: 'go-previous-symbolic',
            can_focus: true,
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: this._extension.gettext('Back'),
        });
        button.connect('clicked', () => {
            if (entry?.set_text)
                entry.set_text('');
            const dialog = this._extension?._dialog;
            if (typeof dialog?._showClock === 'function')
                dialog._showClock();
            else
                authPrompt.cancel?.();
        });
        box.insert_child_at_index(button, 0);
        authPrompt._wackBackButton = button;
        this._ensureSideBlur(button);
        return button;
    }

    _ensurePasswordSides(authPrompt, entry) {
        const box = authPrompt?._mainBox;
        const area = entry?.get_parent?.() ?? null;
        const back = this._ensureBackButton(authPrompt, entry);
        if (box && !authPrompt._wackHintButton) {
            const mark = new St.Label({
                text: '?',
                style_class: 'wack-password-help-mark',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const button = new St.Button({
                style_class: 'wack-password-side-button',
                child: mark,
                can_focus: true,
                x_expand: false,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: this._extension.gettext('Password hint'),
            });
            button.connect('clicked', () => this._togglePasswordHint(authPrompt));
            box.add_child(button);
            authPrompt._wackHintButton = button;
            this._ensureSideBlur(button);
        }
        // Keep the three controls adjacent: back, pill, '?'.
        if (box && back)
            box.set_child_at_index(back, 0);
        if (box && area && area.get_parent() === box)
            box.set_child_at_index(area, 1);
        if (box && authPrompt._wackHintButton)
            box.set_child_at_index(authPrompt._wackHintButton, area && area.get_parent() === box ? 2 : 1);
        for (const actor of [back, authPrompt._wackHintButton]) {
            if (!actor)
                continue;
            actor.x_expand = false;
            actor.y_align = Clutter.ActorAlign.CENTER;
        }
        if (entry && entry.hint_text !== undefined) {
            const placeholder = this._extension.gettext('Enter Password');
            if (entry.hint_text !== placeholder)
                entry.hint_text = placeholder;
            const hintActor = entry.get_hint_actor?.();
            if (hintActor) {
                hintActor.x_align = Clutter.ActorAlign.CENTER;
                hintActor.x_expand = true;
            }
        }
    }

    _ensureSideBlur(button) {
        if (!button || button.get_effect?.('wack-side-blur'))
            return;
        button.add_effect(createKawaseBlurEffect({
            name: 'wack-side-blur',
            mode: 1,
            live: this._blurLive,
            radius: 24,
            brightness: 1.0,
            corner_radius: 999,
        }));
    }

    _stylePasswordSides(tint) {
        const dialog = this._extension?._dialog;
        const authPrompt = dialog?._authPrompt || dialog?._promptBox?._authPrompt;
        if (!authPrompt)
            return;
        const style = sideButtonStyle(tint);
        for (const button of [authPrompt._wackBackButton, authPrompt._wackHintButton]) {
            if (!button)
                continue;
            if (button._wackSideStyle !== style) {
                button._wackSideStyle = style;
                button.set_style(style);
            }
        }
    }

    _togglePasswordHint(authPrompt) {
        let label = authPrompt._wackHintLabel;
        if (!label) {
            label = new St.Label({
                style_class: 'wack-password-hint-popup',
                x_align: Clutter.ActorAlign.CENTER,
            });
            authPrompt.add_child(label);
            authPrompt._wackHintLabel = label;
        }
        const message = authPrompt._message?.text?.trim();
        label.text = message || this._extension.gettext('No password hint is set');
        label.visible = !label.visible;
    }

    syncPromptCardWidth() {
        const dialog = this._extension?._dialog;
        const monitor = Main.layoutManager?.primaryMonitor;
        const span = monitor?.width ?? 0;
        if (!dialog || span <= 0)
            return;

        const authPrompt = dialog._authPrompt || dialog._promptBox?._authPrompt || null;
        if (!authPrompt)
            return;

        const entry = this.findPromptEntry(authPrompt);
        this._watchPasswordLength(entry);
        this._pinPromptChrome(authPrompt, entry);

        const { minWidth, maxWidth } = this._promptWidthLimits(span);
        let width = minWidth;
        if (entry) {
            const node = entry.get_theme_node?.();
            const pad = node?.get_horizontal_padding?.() ?? 0;
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const chrome = Math.max(pad, Math.round(56 * scale));
            const typed = this._typedWidth(entry);
            // Empty field stays at the minimum. Typed bullets push it out
            // until the screen clamp.
            width = typed > 1 ? typed + chrome : minWidth;
        }
        width = Math.round(Math.max(minWidth, Math.min(width, maxWidth)));

        this._ensurePasswordSides(authPrompt, entry);
        if (entry)
            entry._wackPillWidth = width;
        if (authPrompt._wackWidthStyle) {
            authPrompt.set_style(null);
            authPrompt._wackWidthStyle = null;
        }
        if (entry?._wackColor)
            this._updatePromptEntryStyle(entry);
        else if (entry && entry._wackWidthOnly !== width) {
            entry._wackWidthOnly = width;
            entry.set_style(`width: ${width}px !important;`);
        }
        if (entry?._wackWidthOnly === width || entry?._wackColor) {
            authPrompt.queue_relayout();
            let parent = authPrompt.get_parent?.() ?? null;
            while (parent) {
                parent.queue_relayout();
                if (parent === dialog)
                    break;
                parent = parent.get_parent?.() ?? null;
            }
        }
    }

    stopCursorBlink() {
        if (this.cursorBlinkTimeoutId) {
            GLib.source_remove(this.cursorBlinkTimeoutId);
            this.cursorBlinkTimeoutId = null;
        }
        const dialog = this._extension._dialog;
        const authPrompt = dialog
            ? (dialog._authPrompt || (dialog._promptBox ? dialog._promptBox._authPrompt : null))
            : null;
        const entry = this.findPromptEntry(authPrompt);
        if (entry && entry.clutter_text) {
            entry.clutter_text.cursor_blink = false;
            entry.clutter_text.cursor_visible = true;
        }
    }

    applyPromptEntryBackground(entry, color) {
        if (!entry)
            return;

        const isCupertino = this._extension._lockscreenMode === 'cupertino';
        if (color && !isCupertino)
            color = null;

        if (!color) {
            entry.disconnectObject(this);
            if (entry.clutter_text)
                entry.clutter_text.disconnectObject(this);
            if (global.stage)
                global.stage.disconnectObject(entry);

            const dialog = this._extension._dialog;
            const authPrompt = dialog
                ? (dialog._authPrompt || (dialog._promptBox ? dialog._promptBox._authPrompt : null))
                : null;
            if (authPrompt)
                authPrompt.disconnectObject(this);

            const blur = entry.get_effect('wack-prompt-acrylic-blur');
            if (blur)
                entry.remove_effect(blur);

            if (entry._wackOriginalStyle !== undefined) {
                entry.set_style(entry._wackOriginalStyle);
                delete entry._wackOriginalStyle;
            } else {
                entry.set_style(null);
            }
            delete entry._wackColor;
            delete entry._wackPreserveFocus;
            return;
        }

        entry._wackColor = color;
        if (entry._wackOriginalStyle === undefined) {
            entry._wackOriginalStyle = entry.get_style() ?? '';

            entry.connectObject(
                'notify::has-focus', () => this._updatePromptEntryStyle(entry),
                'key-focus-in', () => {
                    entry._wackPreserveFocus = false;
                    this._updatePromptEntryStyle(entry);
                    return Clutter.EVENT_PROPAGATE;
                },
                'key-focus-out', () => {
                    if (this._entryFocusIdleId) {
                        GLib.source_remove(this._entryFocusIdleId);
                        this._entryFocusIdleId = null;
                    }
                    this._entryFocusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        this._entryFocusIdleId = null;
                        if (entry && entry.get_stage && entry.get_stage())
                            this._updatePromptEntryStyle(entry);
                        return GLib.SOURCE_REMOVE;
                    });
                    return Clutter.EVENT_PROPAGATE;
                },
                'destroy', () => {
                    if (this._entryFocusIdleId) {
                        GLib.source_remove(this._entryFocusIdleId);
                        this._entryFocusIdleId = null;
                    }
                    if (global.stage)
                        global.stage.disconnectObject(entry);
                },
                this
            );
            if (entry.clutter_text) {
                entry.clutter_text.connectObject(
                    'notify::has-key-focus', () => this._updatePromptEntryStyle(entry),
                    'key-focus-in', () => {
                        entry._wackPreserveFocus = false;
                        this._updatePromptEntryStyle(entry);
                        return Clutter.EVENT_PROPAGATE;
                    },
                    'key-focus-out', () => {
                        if (this._entryFocusIdleId) {
                            GLib.source_remove(this._entryFocusIdleId);
                            this._entryFocusIdleId = null;
                        }
                        this._entryFocusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                            this._entryFocusIdleId = null;
                            if (entry && entry.get_stage && entry.get_stage())
                                this._updatePromptEntryStyle(entry);
                            return GLib.SOURCE_REMOVE;
                        });
                        return Clutter.EVENT_PROPAGATE;
                    },
                    'activate', () => {
                        entry._wackPreserveFocus = true;
                        this._updatePromptEntryStyle(entry);
                    },
                    this
                );
            }

            if (global.stage) {
                global.stage.connectObject(
                    'notify::key-focus', () => {
                        if (!entry || !entry.get_stage || !entry.get_stage())
                            return;
                        this._updatePromptEntryStyle(entry);
                    },
                    entry
                );
            }

            const dialog = this._extension._dialog;
            const authPrompt = dialog
                ? (dialog._authPrompt || (dialog._promptBox ? dialog._promptBox._authPrompt : null))
                : null;
            if (authPrompt) {
                authPrompt.connectObject(
                    'reset', () => {
                        entry._wackPreserveFocus = false;
                        this._updatePromptEntryStyle(entry);
                    },
                    'failed', () => {
                        entry._wackPreserveFocus = false;
                        this._updatePromptEntryStyle(entry);
                    },
                    'cancelled', () => {
                        entry._wackPreserveFocus = false;
                        this._updatePromptEntryStyle(entry);
                    },
                    this
                );
            }
        }

        this._updatePromptEntryStyle(entry);
    }

    _updatePromptEntryStyle(entry) {
        if (!entry || !entry.get_stage || !entry.get_stage())
            return;

        const color = entry._wackColor;
        if (!color)
            return;

        const keyFocus = global.stage ? global.stage.key_focus : null;
        const textActor = entry.clutter_text ?? null;
        const hasDirectFocus = entry.has_focus ||
            keyFocus === entry ||
            (textActor ? (keyFocus === textActor || textActor.has_key_focus()) : false);

        const isFocused = hasDirectFocus || (entry._wackPreserveFocus === true);

        const visualState = color.visualState ?? color;
        const veilAlpha = getPromptDimVeilAlpha(visualState);

        const vibrancyMode = color.vibrancyMode !== undefined
            ? color.vibrancyMode
            : (this._extension._settings
                ? this._extension._settings.get_string('prompt-vibrancy')
                : 'tonal');
        // When LiveLockScreen video is active, the static wallpaper colour is hidden — force live
        // acrylic blur regardless of the user's vibrancy setting so the prompt blurs the video.
        const isTonal = !this._blurLive && (vibrancyMode === 'tonal' || vibrancyMode === 'less');
        const blurRadius = isTonal ? TONAL_BLUR_RADIUS : PROMPT_BLUR_RADIUS;

        let blur = entry.get_effect('wack-prompt-acrylic-blur');
        if (!blur) {
            blur = createKawaseBlurEffect({
                name: 'wack-prompt-acrylic-blur',
                mode: 1,
                live: false,
                radius: blurRadius,
                brightness: 1.0,
                corner_radius: GLASS_CORNER_RADIUS,
            });
            if (this._blurLive)
                blur.live = true;
            entry.add_effect(blur);
        } else {
            blur.set_enabled(true);
            blur.live = this._blurLive;
            blur.radius = blurRadius;
            blur.corner_radius = GLASS_CORNER_RADIUS;
        }

        const dimFactor = isFocused ? 1.0 : (1.0 - veilAlpha * 0.35);
        let bgStyle;
        if (!isTonal) {
            const tintColor = softenGlassTint(getAcrylicChipBackground(color, isFocused));
            bgStyle = ` background-color: ${tintColor} !important; background-gradient-direction: none !important; background-image: none !important;`;
        } else if (color.start && color.end && color.direction && color.direction !== 'none') {
            const sR = Math.round(color.start.r * dimFactor);
            const sG = Math.round(color.start.g * dimFactor);
            const sB = Math.round(color.start.b * dimFactor);
            const eR = Math.round(color.end.r * dimFactor);
            const eG = Math.round(color.end.g * dimFactor);
            const eB = Math.round(color.end.b * dimFactor);
            const startAlpha = isFocused ? 0.36 : 0.28;
            const endAlpha = isFocused ? 0.26 : 0.18;
            bgStyle = ` background-color: transparent !important; background-gradient-direction: ${color.direction} !important; background-gradient-start: rgba(${sR}, ${sG}, ${sB}, ${startAlpha}) !important; background-gradient-end: rgba(${eR}, ${eG}, ${eB}, ${endAlpha}) !important; background-image: none !important;`;
        } else {
            const curR = Math.round((color.r ?? 255) * dimFactor);
            const curG = Math.round((color.g ?? 255) * dimFactor);
            const curB = Math.round((color.b ?? 255) * dimFactor);
            const alpha = isFocused ? 0.36 : 0.28;
            bgStyle = ` background-image: none !important; background-gradient-direction: none !important; background-color: rgba(${curR}, ${curG}, ${curB}, ${alpha}) !important;`;
        }

        const pillWidth = entry._wackPillWidth ? ` width: ${entry._wackPillWidth}px !important;` : '';
        entry.set_style(`${entry._wackOriginalStyle}${bgStyle}${glassMetrics()}${glassChrome(isFocused)}${pillWidth}`);
        const veil = !isTonal
            ? softenGlassTint(getAcrylicChipBackground(color, isFocused))
            : 'rgba(255, 255, 255, 0.22)';
        this._stylePasswordSides(veil);

        this._lastPromptColor = color;
        this.updatePromptMessageStyle(color);
    }

    updatePromptMessageStyle(color = null, alpha = null) {
        const dialog = this._extension._dialog;
        const authPrompt = dialog
            ? (dialog._authPrompt || (dialog._promptBox ? dialog._promptBox._authPrompt : null))
            : null;
        if (!authPrompt)
            return;

        const promptActor = this._extension ? this._extension._promptActor : null;
        const isCupertino = this._extension._lockscreenMode === 'cupertino' ||
            this._extension._selectedPromptMode === 'cupertino' ||
            authPrompt.has_style_class_name('wack-cupertino-prompt') ||
            (promptActor ? promptActor.has_style_class_name('wack-cupertino-prompt') : false);

        if (!isCupertino)
            return;

        if (color)
            this._lastPromptColor = color;
        if (alpha != null)
            this._lastClockAlpha = alpha;

        const effectiveColor = color
            ?? this._lastPromptColor
            ?? this._extension._lastPromptColor
            ?? (this._extension._avatarManager ? this._extension._avatarManager._lastAvatarColor : null)
            ?? null;

        const effectiveAlpha = alpha
            ?? this._lastClockAlpha
            ?? this._extension._lastClockAlpha
            ?? null;

        if (effectiveColor || effectiveAlpha != null) {
            const msgStyle = getHintTextStyle(effectiveColor, effectiveAlpha);
            if (authPrompt._message) {
                authPrompt._message.set_style(msgStyle);
                authPrompt._message.add_style_class_name('wack-cupertino-message');
            }
            if (authPrompt._capsLockWarningLabel)
                authPrompt._capsLockWarningLabel.set_style(msgStyle);
        }
    }

    _findMenuForButton(button) {
        if (!button)
            return null;
        if (button._menu)
            return button._menu;
        if (button.menu)
            return button.menu;
        if (button._authMenuButton && button._authMenuButton._menu)
            return button._authMenuButton._menu;
        if (button._authMenuButton && button._authMenuButton.menu)
            return button._authMenuButton.menu;
        if (button._sessionMenuButton && button._sessionMenuButton._menu)
            return button._sessionMenuButton._menu;
        if (button._sessionMenuButton && button._sessionMenuButton.menu)
            return button._sessionMenuButton.menu;
        const parent = button.get_parent ? button.get_parent() : null;
        if (parent) {
            if (parent._menu)
                return parent._menu;
            if (parent.menu)
                return parent.menu;
            if (parent._authMenuButton && parent._authMenuButton._menu)
                return parent._authMenuButton._menu;
            if (parent._sessionMenuButton && parent._sessionMenuButton._menu)
                return parent._sessionMenuButton._menu;
        }
        const dialog = this._extension._dialog;
        if (dialog) {
            if (dialog._authMenuButton && dialog._authMenuButton._menu)
                return dialog._authMenuButton._menu;
            if (dialog._sessionMenuButton && dialog._sessionMenuButton._menu)
                return dialog._sessionMenuButton._menu;
            if (dialog._sessionMenuButton && dialog._sessionMenuButton.menu)
                return dialog._sessionMenuButton.menu;
        }
        return null;
    }

    _setupChromeButton(button, color, buttonType = 'generic') {
        if (!button)
            return;

        if (buttonType === 'cancel' && color) {
            const isCupertino = this._extension._lockscreenMode === 'cupertino';
            if (!isCupertino)
                color = null;
        }

        if (!color) {
            button.disconnectObject(this);
            const menu = this._findMenuForButton(button);
            if (menu)
                menu.disconnectObject(button);

            const blur = button.get_effect('wack-cancel-acrylic-blur');
            if (blur)
                button.remove_effect(blur);

            if (button._wackOriginalStyle !== undefined) {
                button.set_style(button._wackOriginalStyle);
                delete button._wackOriginalStyle;
            } else {
                button.set_style(null);
            }
            delete button._wackColor;
            delete button._wackMousePressed;
            delete button._wackKeyPressed;
            delete button._wackButtonType;
            delete button._wackMenuConnected;
            delete button._wackOpenedViaKey;
            return;
        }

        button._wackColor = color;
        button._wackButtonType = buttonType;

        if (button._wackOriginalStyle === undefined) {
            button._wackOriginalStyle = button.get_style() ?? '';

            button.connectObject(
                'notify::hover', () => {
                    if (!button.hover)
                        button._wackMousePressed = false;
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                },
                'notify::has-focus', () => this._updateChromeButtonStyle(button, button._wackButtonType),
                'notify::pseudo-class', () => this._updateChromeButtonStyle(button, button._wackButtonType),
                'notify::checked', () => this._updateChromeButtonStyle(button, button._wackButtonType),
                'clicked', () => {
                    button._wackMousePressed = false;
                    button._wackKeyPressed = false;
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                },
                'button-press-event', () => {
                    button._wackMousePressed = true;
                    button._wackOpenedViaKey = false;
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                    return Clutter.EVENT_PROPAGATE;
                },
                'button-release-event', () => {
                    button._wackMousePressed = false;
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                    return Clutter.EVENT_PROPAGATE;
                },
                'leave-event', () => {
                    button._wackMousePressed = false;
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                    return Clutter.EVENT_PROPAGATE;
                },
                'key-press-event', (actor, event) => {
                    const keyval = event.get_key_symbol();
                    if (keyval === Clutter.KEY_space || keyval === Clutter.KEY_Return || keyval === Clutter.KEY_KP_Enter || keyval === Clutter.KEY_ISO_Enter) {
                        button._wackKeyPressed = true;
                        button._wackOpenedViaKey = true;
                        this._updateChromeButtonStyle(button, button._wackButtonType);
                    }
                    return Clutter.EVENT_PROPAGATE;
                },
                'key-release-event', (actor, event) => {
                    button._wackKeyPressed = false;
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                    return Clutter.EVENT_PROPAGATE;
                },
                'key-focus-out', () => {
                    button._wackKeyPressed = false;
                    button._wackMousePressed = false;
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                },
                this
            );
        }

        const menu = this._findMenuForButton(button);
        if (menu && !button._wackMenuConnected) {
            button._wackMenuConnected = true;
            menu.connectObject(
                'open-state-changed', (m, isOpen) => {
                    button._wackMousePressed = false;
                    button._wackKeyPressed = false;
                    if (!isOpen) {
                        button._wackOpenedViaKey = false;
                    }
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                },
                button
            );
        }

        this._updateChromeButtonStyle(button, buttonType);
    }

    _updateChromeButtonStyle(button, buttonType = 'generic') {
        const color = button._wackColor;
        if (!color)
            return;

        const menu = this._findMenuForButton(button);
        if (menu && !button._wackMenuConnected) {
            button._wackMenuConnected = true;
            menu.connectObject(
                'open-state-changed', (m, isOpen) => {
                    button._wackMousePressed = false;
                    button._wackKeyPressed = false;
                    if (!isOpen) {
                        button._wackOpenedViaKey = false;
                    }
                    this._updateChromeButtonStyle(button, button._wackButtonType);
                },
                button
            );
        }

        const isMenuOpen = menu ? menu.isOpen : false;

        const isPressed = button._wackMousePressed ||
            button._wackKeyPressed ||
            isMenuOpen ||
            button.has_style_pseudo_class('active') ||
            button.has_style_pseudo_class('checked') ||
            button.checked;
        const isHovered = button.hover && !isPressed;
        const isFocused = button.has_focus || (isMenuOpen && button._wackOpenedViaKey);

        const colorObj = buttonType === 'cancel'
            ? (color.cancelColor ?? (color.r !== undefined ? color : null))
            : buttonType === 'a11y'
                ? (color.a11yColor ?? (color.r !== undefined ? color : null))
                : buttonType === 'session'
                    ? (color.sessionColor ?? (color.r !== undefined ? color : null))
                    : color;

        if (!colorObj || colorObj.r == null || colorObj.g == null || colorObj.b == null)
            return;

        const visualState = colorObj.visualState ?? color.visualState ?? colorObj;
        const hoverAlpha = getChromeAlpha(visualState, 'hover');
        const activeAlpha = getChromeAlpha(visualState, 'active');
        const focusAlpha = getChromeAlpha(visualState, 'focus');

        let curR = colorObj.r;
        let curG = colorObj.g;
        let curB = colorObj.b;

        if (isPressed) {
            const invA = 1 - activeAlpha;
            curR = Math.min(255, Math.max(0, Math.round(curR * invA + 255 * activeAlpha)));
            curG = Math.min(255, Math.max(0, Math.round(curG * invA + 255 * activeAlpha)));
            curB = Math.min(255, Math.max(0, Math.round(curB * invA + 255 * activeAlpha)));
        } else if (isHovered) {
            const invA = 1 - hoverAlpha;
            curR = Math.min(255, Math.max(0, Math.round(curR * invA + 255 * hoverAlpha)));
            curG = Math.min(255, Math.max(0, Math.round(curG * invA + 255 * hoverAlpha)));
            curB = Math.min(255, Math.max(0, Math.round(curB * invA + 255 * hoverAlpha)));
        }

        let overlayStyle = '';
        if (isHovered) {
            overlayStyle += ` color: #ffffff !important;`;
        }
        if (isFocused) {
            overlayStyle += ` border: 1px solid rgba(255, 255, 255, 0.8) !important;`;
        }

        let shadowStyle = '';
        if (buttonType === 'cancel') {
            const rawShadow = colorObj.shadowAlpha ?? color.shadowAlpha ?? visualState.shadowAlpha;
            if (rawShadow !== undefined && rawShadow !== null && rawShadow > 0) {
                const cancelShadowAlpha = rawShadow * 0.75;
                shadowStyle = ` box-shadow: 0 2px 24px rgba(0, 0, 0, ${cancelShadowAlpha.toFixed(3)}) !important;`;
            }

            const blur = button.get_effect('wack-cancel-acrylic-blur');
            if (blur)
                button.remove_effect(blur);
        }

        const bgStyle = ` background-image: none !important; background-gradient-direction: none !important; background-color: rgb(${curR}, ${curG}, ${curB}) !important;${overlayStyle}${shadowStyle}`;

        button.set_style(`${button._wackOriginalStyle}${bgStyle}`);
    }

    applyCancelButtonBackground(button, color) {
        const isCupertino = this._extension._lockscreenMode === 'cupertino';
        this._setupChromeButton(button, isCupertino ? color : null, 'cancel');
    }

    applyA11yButtonBackground(button, color) {
        this._setupChromeButton(button, color, 'a11y');
    }

    applySessionButtonBackground(button, color) {
        this._setupChromeButton(button, color, 'session');
    }

    clearCupertinoPromptBackground() {
        const dialog = this._extension._dialog;
        const authPrompt = dialog
            ? (dialog._authPrompt || (dialog._promptBox ? dialog._promptBox._authPrompt : null))
            : null;
        const entry = this.findPromptEntry(authPrompt);
        if (entry)
            this.applyPromptEntryBackground(entry, null);

        const cancelButton = authPrompt ? authPrompt.cancelButton : null;
        if (cancelButton)
            this.applyCancelButtonBackground(cancelButton, null);

        if (authPrompt && authPrompt._message) {
            authPrompt._message.set_style(null);
            authPrompt._message.remove_style_class_name('wack-cupertino-message');
        }
        if (authPrompt && authPrompt._capsLockWarningLabel)
            authPrompt._capsLockWarningLabel.set_style(null);
    }

    clearBottomButtonsBackground() {
        const dialog = this._extension._dialog;
        if (!dialog) return;

        let a11yButton = dialog._a11yMenuButton;
        if (!a11yButton && dialog._bottomButtonGroup) {
            a11yButton = dialog._bottomButtonGroup._a11yMenuButton ||
                dialog._bottomButtonGroup.get_children().find(c => c.has_style_class_name('a11y-button'));
        }
        if (a11yButton)
            this.applyA11yButtonBackground(a11yButton, null);

        let sessionButton = dialog._authMenuButton;
        if (!sessionButton && dialog._sessionMenuButton) {
            sessionButton = dialog._sessionMenuButton._button ||
                dialog._sessionMenuButton.get_child() ||
                dialog._sessionMenuButton;
        }
        if (!sessionButton && dialog._bottomButtonGroup) {
            const bg = dialog._bottomButtonGroup;
            sessionButton = bg._authMenuButton;
            if (!sessionButton && bg._sessionMenuButton) {
                sessionButton = bg._sessionMenuButton._button || bg._sessionMenuButton;
            }
            if (!sessionButton) {
                sessionButton = bg.get_children().find(c =>
                    c.has_style_class_name('login-dialog-auth-menu-button') ||
                    c.has_style_class_name('login-dialog-session-list-button'));
            }
        }
        if (sessionButton)
            this.applySessionButtonBackground(sessionButton, null);
    }

    onAuthPromptAllocation() {
        if (!this._extension._promptActor || !this._extension._promptActor.has_style_class_name('wack-cupertino-prompt'))
            return;

        let wellH = 0;
        const restPrompt = (this._extension._cupertinoPromptManager
            ? this._extension._cupertinoPromptManager.restPrompt
            : null) || this._extension._cupertinoRestPrompt;
        if (restPrompt && restPrompt._userWell) {
            const [, , , hSize] = restPrompt._userWell.get_preferred_size();
            wellH = hSize > 0 ? hSize : 0;
        }

        let yCenterFraction = null;
        let promptBounds = null;
        const dialog = this._extension._dialog;
        const authPrompt = dialog
            ? (dialog._authPrompt || (dialog._promptBox ? dialog._promptBox._authPrompt : null))
            : null;
        const entry = this.findPromptEntry(authPrompt) ||
            (restPrompt ? restPrompt._hintBox : null);
        if (entry) {
            const [xTrans, yTrans] = entry.get_transformed_position();
            const wTrans = entry.get_width() || 0;
            const hTrans = entry.get_height() || 0;
            const monitor = Main.layoutManager.primaryMonitor;
            const monitorX = monitor ? monitor.x : 0;
            const monitorY = monitor ? monitor.y : 0;
            const monitorHeight = monitor ? monitor.height : 1080;
            const monitorWidth = monitor ? monitor.width : 1920;
            if (yTrans > 0 && monitorHeight > 0)
                yCenterFraction = (yTrans + hTrans / 2 - monitorY) / monitorHeight;
            if (wTrans > 0 && hTrans > 0 && monitorWidth > 0 && monitorHeight > 0 && xTrans >= monitorX && yTrans >= monitorY) {
                promptBounds = {
                    x1: Math.max(0, Math.min(1, (xTrans - monitorX) / monitorWidth)),
                    x2: Math.max(0, Math.min(1, (xTrans + wTrans - monitorX) / monitorWidth)),
                    y1: Math.max(0, Math.min(1, (yTrans - monitorY) / monitorHeight)),
                    y2: Math.max(0, Math.min(1, (yTrans + hTrans - monitorY) / monitorHeight)),
                };
            }
        }

        const wellChanged = wellH !== this.lastWellH;
        const yCenterChanged = yCenterFraction !== null &&
            (this.lastYCenterFraction === undefined || Math.abs(yCenterFraction - this.lastYCenterFraction) > 0.001);
        const boundsChanged = promptBounds && (!this.lastPromptBounds ||
            Math.abs(promptBounds.x1 - this.lastPromptBounds.x1) > 0.002 ||
            Math.abs(promptBounds.x2 - this.lastPromptBounds.x2) > 0.002 ||
            Math.abs(promptBounds.y1 - this.lastPromptBounds.y1) > 0.002);

        if (wellChanged || yCenterChanged || boundsChanged) {
            if (wellChanged) this.lastWellH = wellH;
            if (yCenterChanged) this.lastYCenterFraction = yCenterFraction;
            if (boundsChanged) this.lastPromptBounds = promptBounds;
            this._extension._updateClockAlphaAndPromptColor().catch(e => {
                _logError('[WACK/Extension] Failed to update prompt background in allocation: ' + e);
            });
        }
    }

    setBlurLive(live) {
        const boolVal = Boolean(live);
        this._blurLive = boolVal;
        const dialog = this._extension ? this._extension._dialog : null;
        if (!dialog) return;
        const authPrompt = dialog._authPrompt ||
            (dialog._promptBox ? dialog._promptBox._authPrompt : null);
        const entry = this.findPromptEntry(authPrompt);
        if (!entry) return;
        const blur = entry.get_effect('wack-prompt-acrylic-blur');
        if (blur)
            blur.live = boolVal;
    }

    teardown() {
        if (this._widthIdleId) {
            GLib.source_remove(this._widthIdleId);
            this._widthIdleId = 0;
        }
        if (this._entryFocusIdleId) {
            GLib.source_remove(this._entryFocusIdleId);
            this._entryFocusIdleId = null;
        }
        this.stopCursorBlink();
        if (this._extension._dialogDestroyed)
            return;
        this.clearCupertinoPromptBackground();
        this.clearBottomButtonsBackground();
    }
}
