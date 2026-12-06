"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview A contact sensor that opens when pages are not going out.
 *
 * A contact sensor because HomeKit sends a notification when one opens and
 * can trigger an automation from it, which is the one channel left when the
 * paging service itself is unreachable.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DeliverySensor = void 0;
const base_accessory_1 = require("./base-accessory");
/** PagerDuty delivery health, as a HomeKit contact sensor. */
class DeliverySensor extends base_accessory_1.BaseAccessory {
    service;
    constructor(init) {
        super(init);
        const { Characteristic, Service: HapService } = this.host.hap;
        this.service = this.requireService(HapService.ContactSensor);
        this.service.setCharacteristic(Characteristic.Name, this.displayName);
        this.service
            .getCharacteristic(Characteristic.ContactSensorState)
            .onGet(() => {
            this.requireAvailable();
            return this.stateFor(this.host.isDeliveryFault());
        });
    }
    /** The controller logs each change, so the log says the same with the sensor turned off. */
    publishState() {
        this.publish(this.service, this.host.hap.Characteristic.ContactSensorState, this.stateFor(this.host.isDeliveryFault()));
    }
    /** "Detected" is HomeKit's word for a closed contact, the resting state. */
    stateFor(fault) {
        const { ContactSensorState } = this.host.hap.Characteristic;
        return fault ? ContactSensorState.CONTACT_NOT_DETECTED : ContactSensorState.CONTACT_DETECTED;
    }
}
exports.DeliverySensor = DeliverySensor;
