"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.refuseUnidentified = refuseUnidentified;
const host_1 = require("./host");
/** Make every switch and contact sensor of an accessory show No Response. */
function refuseUnidentified(host, accessory) {
    const { Characteristic, Service } = host.hap;
    const refuse = () => {
        throw (0, host_1.noResponse)(host.api);
    };
    for (const service of accessory.services) {
        if (service.UUID === Service.Switch.UUID) {
            service.getCharacteristic(Characteristic.On).onGet(refuse).onSet(refuse);
        }
        else if (service.UUID === Service.ContactSensor.UUID) {
            service.getCharacteristic(Characteristic.ContactSensorState).onGet(refuse);
        }
    }
}
