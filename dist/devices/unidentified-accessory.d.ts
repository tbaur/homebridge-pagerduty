/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview A cached accessory that no longer says what it is.
 *
 * Its saved context cannot be read, so there is no alert or signal to connect
 * it to. Without handlers, HAP-NodeJS would answer from its cache and store a
 * write as if it had worked, so its switches and sensors refuse instead.
 */
import type { PlatformAccessory } from 'homebridge' with { 'resolution-mode': 'import' };
import { type AccessoryHost } from './host';
/** Make every switch and contact sensor of an accessory show No Response. */
export declare function refuseUnidentified(host: Pick<AccessoryHost, 'api' | 'hap'>, accessory: PlatformAccessory): void;
