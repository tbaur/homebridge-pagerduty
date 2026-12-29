"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Lookups over the validated `signals` settings.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.noHeldSignals = noHeldSignals;
exports.pluginOf = pluginOf;
exports.isSignalHeld = isSignalHeld;
exports.isSwitchHeld = isSwitchHeld;
exports.isSwitchAccessoryKept = isSwitchAccessoryKept;
exports.allowedPlugins = allowedPlugins;
exports.signalSettings = signalSettings;
exports.requestedSignalSwitches = requestedSignalSwitches;
exports.signalSwitches = signalSwitches;
exports.signalSwitchesPastCap = signalSwitchesPastCap;
const settings_1 = require("../settings");
const schema_1 = require("./schema");
/** Nothing held. */
function noHeldSignals() {
    return { all: false, plugins: [], switches: { plugins: [], signals: [] } };
}
/** The plugin in a `<plugin>/<signal>` key. */
function pluginOf(refKey) {
    return refKey.slice(0, refKey.lastIndexOf('/'));
}
/**
 * True when a signal is held for an invalid entry, by `<plugin>/<signal>`:
 * whether its plugin may page is unknown, so nothing is sent or removed.
 */
function isSignalHeld(config, refKey) {
    const held = config.heldSignals;
    return held.all || held.plugins.includes(pluginOf(refKey));
}
/**
 * True when a signal's switch is kept as it was, by `<plugin>/<signal>`,
 * because its setting could not be read. Its accessory stays, answering No
 * Response, and a signal that had a switch keeps following it. Every held
 * signal's switch is held too.
 */
function isSwitchHeld(config, refKey) {
    const { switches } = config.heldSignals;
    return isSignalHeld(config, refKey)
        || switches.signals.includes(refKey)
        || switches.plugins.includes(pluginOf(refKey));
}
/**
 * True when a signal switch's accessory stays although it does not work: a held
 * switch, or one past the cap, because checking one more box must not remove a
 * switch that already exists. Past the cap only the accessory stays. The signal
 * follows its row, because nobody could turn off a page made by hand on a
 * switch that shows No Response.
 */
function isSwitchAccessoryKept(config, refKey) {
    return isSwitchHeld(config, refKey) || signalSwitchesPastCap(config).some((signal) => (0, schema_1.signalRefKey)(signal) === refKey);
}
/** The plugins allowed to page. */
function allowedPlugins(config) {
    return config.signalPlugins.filter((entry) => entry.allow).map((entry) => entry.plugin);
}
/**
 * The settings for a signal, or undefined when its plugin may not page.
 *
 * A signal that an allowed plugin starts writing after the user saved the
 * settings screen pages with the defaults, as if every box were left alone.
 */
function signalSettings(config, ref) {
    const entry = config.signalPlugins.find((candidate) => candidate.plugin === ref.plugin && candidate.allow);
    if (entry === undefined) {
        return undefined;
    }
    return entry.signals.find((candidate) => candidate.signal === ref.signal) ?? {
        plugin: ref.plugin,
        signal: ref.signal,
        enabled: true,
        bypassMaintenance: false,
        switch: false,
        switchName: (0, schema_1.defaultSignalSwitchName)(ref.signal),
    };
}
/** Every signal that asks for a switch, ignoring the cap. */
function requestedSignalSwitches(config) {
    return config.signalPlugins
        .filter((entry) => entry.allow)
        .flatMap((entry) => entry.signals.filter((signal) => signal.enabled && signal.switch));
}
/** The signals that get a switch: those that ask for one, up to the cap. */
function signalSwitches(config) {
    return requestedSignalSwitches(config).slice(0, settings_1.MAX_SIGNAL_SWITCHES);
}
/** The signals that ask for a switch and get none, because of the cap. */
function signalSwitchesPastCap(config) {
    return requestedSignalSwitches(config).slice(settings_1.MAX_SIGNAL_SWITCHES);
}
