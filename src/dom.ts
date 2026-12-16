export function element<T extends HTMLElement = HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

export function load(key: string): string {
    try { return localStorage.getItem("ts-snes:" + key) ?? ""; }
    catch { return ""; }
}

export function save(key: string, value: string) {
    try { localStorage.setItem("ts-snes:" + key, value); }
    catch { /* Keep the controls usable when storage is blocked. */ }
}
