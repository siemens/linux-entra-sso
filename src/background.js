/*
 * SPDX-License-Identifier: MPL-2.0
 * SPDX-FileCopyrightText: Copyright 2024 Siemens AG
 */

import { create_platform } from "./platform-factory.js";
import { Broker } from "./broker.js";
import { AccountManager, DEFAULT_STORE } from "./account.js";
import { getLogger } from "./utils.js";
import { PolicyManager } from "./policy.js";
import { DeviceManager } from "./device.js";
import { AppStateMachine } from "./app-state.js";
import { Feature, SettingsManager } from "./settings.js";

const log = getLogger("app");

const PLATFORM = create_platform();
let broker = null;
let policyManager = null;
let settingsManager = null;
let accountManager = null;
let deviceManager = null;

let port_menu = null;
/* container the open popup is acting on (per its active tab) */
let menu_store = DEFAULT_STORE;
const app_state = new AppStateMachine();
/* status messages to surface in the UI, keyed by the reporting source */
const status_by_source = new Map();

/*
 * Check if all conditions for SSO are met for the given container.
 */
function is_operational(store = undefined) {
    return Boolean(
        !is_in_error_state() &&
            accountManager.isActive(store) &&
            accountManager.getActive(store),
    );
}

/*
 * Resolve whether and with which account to inject SSO for a cookie store.
 * Passed to the platform so it can decide per request (per container).
 */
function resolve_injection(store) {
    return {
        active: is_operational(store),
        account: accountManager.getActive(store),
    };
}

/*
 * Update the status message of a source. Pass a null text to withdraw it,
 * which leaves messages of other sources untouched.
 */
function report_status(source, text, is_error = false) {
    if (text) status_by_source.set(source, { text, error: is_error });
    else status_by_source.delete(source);
    notify_state_change(true);
}

/* The status shown in the UI, errors take precedence over progress messages. */
function current_status() {
    const all = [...status_by_source.values()];
    return all.find((s) => s.error) ?? all[0] ?? null;
}

function is_in_error_state() {
    return broker.hasConnectionError() || app_state.has_failed();
}

async function on_permissions_changed() {
    log.info("permissions changed, reload host_permissions");
    await PLATFORM.update_host_permissions();
    notify_state_change();
}

/*
 * Update the UI according to the current state
 */
async function update_tray(action_needed) {
    chrome.action.enable();
    chrome.action.setBadgeText({
        text: action_needed ? "1" : null,
    });
    const store = PLATFORM.get_current_store();
    if (is_operational(store)) {
        const account = accountManager.getActive(store);
        const color = await PLATFORM.get_current_container_color();
        const imgdata = {};
        let icon_title = account.username();

        // shorten the title a bit
        icon_title = PLATFORM.transform_ui_title(icon_title);
        chrome.action.setTitle({
            title: icon_title,
        });
        for (const r of [16, 32, 48]) {
            imgdata[r] = await account.getDecoratedAvatar(r, color);
        }
        chrome.action.setIcon({
            imageData: imgdata,
        });
        return;
    }
    /* inactive states */
    const color = await PLATFORM.get_current_container_color();
    if (color) {
        /* keep the container ring so the disabled icon still identifies it */
        const imgdata = {};
        for (const r of [16, 32, 48]) {
            imgdata[r] = await PLATFORM.getDisabledIconData(r, color);
        }
        chrome.action.setIcon({ imageData: imgdata });
    } else {
        PLATFORM.setIconDisabled();
    }
    let title = "EntraID SSO disabled";
    if (accountManager.isActive(store))
        title = "EntraID SSO disabled (waiting for broker)";
    if (accountManager.hasAccounts() == 0) {
        title = "EntraID SSO disabled (no accounts registered)";
    }
    if (!broker.isConnected()) {
        title = "EntraID SSO disabled (no connection to host application)";
    }
    // We have limited space on Thunderbird, hence shorten the title
    title = PLATFORM.transform_ui_title(title);
    chrome.action.setTitle({ title: title });
}

/*
 * Update the tray icon, (un)register the handlers and notify
 * the menu about a state change.
 */
function notify_state_change(ui_only = false) {
    // on service worker startup, delay all updates until we restored
    // the application state from storage.
    if (!app_state.is_restored()) return;
    const gpo_update = policyManager.getPolicyUpdate(
        PLATFORM.well_known_app_filters,
    );
    const ui_status = current_status();
    /* host permission for the cloud of the account the tab uses */
    const tab_sso_url = PLATFORM.getSsoUrl(
        accountManager.getActive(PLATFORM.get_current_store()) ?? null,
    );
    let action_needed =
        !PLATFORM.is_sso_url_permitted(tab_sso_url) ||
        gpo_update.pending ||
        Boolean(ui_status?.error) ||
        is_in_error_state();
    update_tray(action_needed);
    if (!ui_only && !broker.hasConnectionError()) {
        log.debug("update handlers");
        PLATFORM.update_request_handlers(
            is_operational(),
            accountManager.getActive(),
            broker,
            resolve_injection,
        );
    }
    if (port_menu === null) return;
    deviceManager.updateDeviceInfo(broker).then((updated) => {
        /* only notify on success to avoid indefinite recursion as errors are not cached */
        if (updated) {
            deviceManager.persist();
            notify_state_change(true);
        }
    });
    PLATFORM.loadBrokerVersions(broker).then((updated) => {
        if (updated) {
            PLATFORM.persist();
            notify_state_change(true);
        }
    });
    const selected = accountManager.getActive(menu_store);
    port_menu.postMessage({
        event: "stateChanged",
        accounts: accountManager
            .getRegistered()
            .map((a) => a.toMenuObject(a === selected)),
        nm_connected: broker.isConnected(),
        device: deviceManager.getDevice(),
        enabled: accountManager.isActive(menu_store),
        host_version: PLATFORM.host_versions.native,
        broker_version: PLATFORM.host_versions.broker,
        sso_url: PLATFORM.getSsoUrl(selected ?? null),
        gpo_update: gpo_update,
        ui_status: ui_status,
        app_state: app_state.state,
        features: Object.values(Feature).map((f) => ({
            name: f,
            enabled: settingsManager.isEnabled(f),
            managed: settingsManager.isManaged(f),
        })),
    });
}

async function on_message_menu(request) {
    if (request.command == "set-feature") {
        if (await settingsManager.set(request.feature, request.enabled)) {
            if (request.feature == Feature.PROFILE_PICTURE) {
                await accountManager.reloadProfilePictures(broker);
                accountManager.persist();
            }
        }
        notify_state_change();
        return;
    }
    if (request.command == "container") {
        menu_store = PLATFORM.store_key(request.store);
        notify_state_change(true);
        return;
    }
    if (is_in_error_state()) {
        notify_state_change(true);
        return;
    }
    const store = PLATFORM.store_key(request.store);
    if (request.command == "enable") {
        accountManager.setActive(true, store);
        const account = accountManager.selectAccount(request.username, store);
        if (account) log.info("select account " + account.username());
    } else if (request.command == "disable") {
        accountManager.setActive(false, store);
        accountManager.logout(store);
    }
    accountManager.persist();
    notify_state_change();
}

async function on_broker_state_change(online) {
    if (online) {
        log.debug("DBus broker is online");
    } else {
        log.debug("DBus broker is offline");
    }
    // unblock the initial data loading once the host reported a state.
    app_state.broker_ready();
    notify_state_change(true);
}

async function bootstrap_from_broker() {
    if (!(await app_state.begin_bootstrap())) return;
    report_status("bootstrap", "Refreshing broker data\u2026");
    try {
        await accountManager.loadAccounts(broker);
        accountManager.persist();
        app_state.bootstrap_succeeded();
        await mark_bootstrapped();
        report_status("bootstrap", null);
    } catch (error) {
        app_state.bootstrap_failed();
        report_status(
            "bootstrap",
            "Failed to load data from broker: " + error,
            true,
        );
    }
    notify_state_change();
    await resolve_sso_urls();
}

/*
 * Discover the cloud (authorization endpoint) of accounts that do not have
 * one yet. SSO stays off for an account until its cloud is known.
 */
async function resolve_sso_urls() {
    if (!accountManager.hasUnresolvedSsoUrls()) return;
    const failed = await accountManager.resolveSsoUrls();
    accountManager.persist();
    report_status(
        "cloud",
        failed.length
            ? "Failed to determine the sign-in endpoint of " +
                  failed.map((a) => a.username()).join(", ")
            : null,
        true,
    );
    notify_state_change();
}

async function on_storage_changed(_changes, areaName) {
    if (areaName == "managed") {
        await policyManager.load_policies();
        notify_state_change();
    }
}

/* whether the broker was already queried during this browser session */
async function was_bootstrapped() {
    const data = await chrome.storage.session.get("bootstrap_done");
    return Boolean(data.bootstrap_done);
}

function mark_bootstrapped() {
    return chrome.storage.session.set({ bootstrap_done: true });
}

function on_startup() {
    if (!app_state.initialize()) {
        log.debug("linux-entra-sso already initialized");
        return;
    }
    log.info("start linux-entra-sso on " + PLATFORM.browser);
    PLATFORM.set_status_handler((text, is_error) =>
        report_status("platform", text, is_error),
    );
    /* refresh the UI when the user switches to a tab of another container */
    PLATFORM.set_container_change_handler(() => notify_state_change(true));
    policyManager = new PolicyManager();
    settingsManager = new SettingsManager(policyManager);

    chrome.storage.onChanged.addListener(on_storage_changed);
    chrome.permissions.onAdded.addListener(on_permissions_changed);
    chrome.permissions.onRemoved.addListener(on_permissions_changed);

    broker = new Broker("linux_entra_sso", on_broker_state_change);
    accountManager = new AccountManager(settingsManager);
    deviceManager = new DeviceManager(accountManager, settingsManager);
    Promise.all([
        PLATFORM.update_host_permissions(),
        PLATFORM.restore(),
        PLATFORM.refresh_current_store(),
        policyManager.load_policies(),
        settingsManager.restore(),
        accountManager.restore(),
        deviceManager.restore(),
        broker.restore(),
        was_bootstrapped(),
    ]).then((results) => {
        const bootstrapped = results[results.length - 1];
        if (bootstrapped) {
            app_state.restored_authoritative();
            PLATFORM.update_request_handlers(
                is_operational(),
                accountManager.getActive(),
                broker,
                resolve_injection,
            );
            notify_state_change();
            /* e.g. accounts cached by a version without cloud discovery */
            resolve_sso_urls();
            return;
        }
        app_state.restored();
        notify_state_change();
        /* asynchronously load external state */
        broker.connect();
        bootstrap_from_broker();
    });

    chrome.runtime.onConnect.addListener((port) => {
        port_menu = port;
        port_menu.onMessage.addListener(on_message_menu);
        port_menu.onDisconnect.addListener(() => {
            port_menu = null;
        });
        if (app_state.may_bootstrap()) {
            broker.connect();
            bootstrap_from_broker();
        } else if (app_state.is_restored()) {
            /* retry accounts whose cloud could not be determined */
            resolve_sso_urls();
        }
        notify_state_change(true);
    });
}

// use this API to prevent the extension from being disabled
chrome.runtime.onStartup.addListener(on_startup);

on_startup();
