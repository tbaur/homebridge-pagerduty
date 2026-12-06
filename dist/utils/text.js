"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Text helpers shared by config validation and the signal reader.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.cutToLength = cutToLength;
/**
 * The longest start of `text` that fits in `max` UTF-16 units, cut between
 * code points. A cut inside a character that takes two units would leave half
 * of it, which HomeKit and PagerDuty both reject.
 */
function cutToLength(text, max) {
    if (text.length <= max) {
        return text;
    }
    let cut = '';
    for (const character of text) {
        if (cut.length + character.length > max) {
            break;
        }
        cut += character;
    }
    return cut;
}
