/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Text helpers shared by config validation and the signal reader.
 */
/**
 * The longest start of `text` that fits in `max` UTF-16 units, cut between
 * code points. A cut inside a character that takes two units would leave half
 * of it, which HomeKit and PagerDuty both reject.
 */
export declare function cutToLength(text: string, max: number): string;
