-- Offline tests for 2-gota-live-fetch.lua, run against a real Gota checkout
-- using the stub preamble from Gota's own tests/run.lua:
--
--   luajit test_live_fetch.lua /path/to/gota.koplugin

local gota_dir = assert(arg[1], "usage: luajit test_live_fetch.lua /path/to/gota.koplugin")
local here = arg[0]:match("^(.*)/") or "."

-- Reuse Gota's stubs (logger, socket.http, ssl.https, ltn12, socketutil, ...)
local run_src = assert(io.open(gota_dir .. "/tests/run.lua")):read("*a")
local preamble = run_src:sub(1, assert(run_src:find("\nlocal total = 0")))
package.path = gota_dir .. "/?.lua;" .. package.path
assert(loadstring(preamble, "gota-preamble"))()

local registered
package.preload["userpatch"] = function()
    return { registerPatchPluginFunc = function(name, fn) registered = { name = name, fn = fn } end }
end
local stored = {}
package.preload["luasettings"] = function()
    return { open = function()
        return {
            readSetting = function(_, key) return stored[key] end,
            saveSetting = function(_, key, value) stored[key] = value end,
            flush = function() end,
        }
    end }
end

local Patch = dofile(here .. "/2-gota-live-fetch.lua")
local API = require("gota_api")
local http = require("socket.http")

local passed, failed = 0, 0
local function test(name, fn)
    local ok, err = pcall(fn)
    if ok then passed = passed + 1; print("ok - " .. name)
    else failed = failed + 1; print("not ok - " .. name .. "\n    " .. tostring(err)) end
end
local function eq(a, b, msg)
    if a ~= b then error((msg or "") .. " expected " .. tostring(b) .. ", got " .. tostring(a), 2) end
end
local function contains(s, sub) assert(tostring(s):find(sub, 1, true), tostring(s) .. " lacks " .. sub) end

-- A scripted network: routes[url] = function(request) -> status, headers, body
local routes, seen = {}, {}
local function respond(request)
    seen[#seen + 1] = { url = request.url, headers = request.headers, proxy = request.proxy }
    local route = routes[request.url]
    if not route then return nil, "connection refused" end
    local status, headers, body = route(request)
    if body and request.sink then request.sink(body) end
    if request.sink then request.sink(nil) end
    return 1, status, headers or {}, "HTTP/1.1 " .. status
end
http.request = respond
local fake_tls = { request = function(_, request) return respond(request) end,
    getSecurityInfo = function() return {} end }

local function newApi()
    local api = API:new({
        getToken = function() return "RAINDROP-SECRET" end,
        isTLSVerificationEnabled = function() return true end,
        getTLSCAFile = function() return nil end,
    })
    api.tls = fake_tls
    return api
end

local function reset()
    for k in pairs(routes) do routes[k] = nil end
    for i = #seen, 1, -1 do seen[i] = nil end
    for k in pairs(stored) do stored[k] = nil end
    Patch.Config.values = nil
    for k in pairs(Patch.registry) do Patch.registry[k] = nil end
end

local function assertNoRaindropCredentials()
    for _, req in ipairs(seen) do
        if not req.url:find("api.raindrop.io", 1, true) then
            for key, value in pairs(req.headers or {}) do
                assert(key:lower() ~= "authorization", "Authorization sent to " .. req.url)
                assert(not tostring(value):find("RAINDROP-SECRET", 1, true), "token leaked to " .. req.url)
            end
        end
    end
end

local html = "<html><body><article><p>Hello</p></article></body></html>"
local LINK = "https://example.com/post?a=1&b=2"
local EXTRACT = "http://pumpkin:8787/extract?url=https%3A%2F%2Fexample.com%2Fpost%3Fa%3D1%26b%3D2"
local CACHE = "https://api.raindrop.io/rest/v1/raindrop/42/cache"

-- --------------------------------------------------------------------------

test("registers for the gota plugin and installs idempotently", function()
    eq(registered.name, "gota")
    local Gota = { getSubMenuItems = function()
        return { { text = "Search" }, { text = "Configuration", sub_item_table = { { text = "Token" } } } }
    end }
    registered.fn(Gota)
    registered.fn(Gota) -- KOReader calls it once per FileManager/Reader instance
    local items = Gota.getSubMenuItems(Gota)
    eq(#items[2].sub_item_table, 2, "config entries")
    contains(items[2].sub_item_table[2].text, "Live fetch")
end)

test("shim opens the gates only for items with an http(s) link", function()
    reset()
    local rd = Patch.shim({ _id = 42, link = LINK, cache = { status = "invalid-origin", size = 999 } })
    eq(rd.cache.status, "ready"); eq(rd.cache.gota_live, true); eq(rd.cache.size, nil)
    eq(Patch.registry[42].live_only, true)
    local ready = Patch.shim({ _id = 43, link = LINK, cache = { status = "ready", size = 10 } })
    eq(ready.cache.gota_live, nil); eq(Patch.registry[43].live_only, false)
    local bad = Patch.shim({ _id = 44, link = "javascript:alert(1)", cache = {} })
    eq(bad.cache.status, nil); eq(Patch.registry[44], nil)
    Patch.shim({ _id = 45, link = "https://user:pw@example.com/", cache = {} })
    eq(Patch.registry[45], nil)
end)

test("free-tier item goes to the extractor through the proxy, without credentials", function()
    reset()
    Patch.shim({ _id = 42, link = LINK, cache = {} })
    routes[EXTRACT] = function() return 200, { ["content-type"] = "text/html; charset=utf-8" }, html end
    local body, err = newApi():getRaindropCache(42, 1024 * 1024)
    eq(err, nil); eq(body, html)
    eq(#seen, 1); eq(seen[1].url, EXTRACT); eq(seen[1].proxy, "http://127.0.0.1:1056")
    eq(seen[1].headers["Accept"]:sub(1, 9), "text/html")
    assertNoRaindropCredentials()
end)

test("extractor failure falls back to a direct fetch with a browser UA", function()
    reset()
    Patch.shim({ _id = 42, link = LINK, cache = {} })
    routes[EXTRACT] = function() return 422, { ["content-type"] = "text/plain" }, "extracted content too short\n" end
    routes[LINK] = function() return 200, { ["Content-Type"] = "text/html" }, html end
    local body, err = newApi():getRaindropCache(42, 1024 * 1024)
    eq(err, nil); eq(body, html)
    eq(seen[2].url, LINK); eq(seen[2].proxy, nil)
    contains(seen[2].headers["User-Agent"], "Mozilla/5.0")
    assertNoRaindropCredentials()
end)

test("direct fetch follows relative redirects and never forwards credentials", function()
    reset()
    stored.extractor_url = ""
    Patch.shim({ _id = 42, link = "https://example.com/a/b", cache = {} })
    routes["https://example.com/a/b"] = function() return 301, { location = "../c?x=1" } end
    routes["https://example.com/c?x=1"] = function() return 302, { Location = "http://www.example.com/final" } end
    routes["http://www.example.com/final"] = function() return 200, { ["content-type"] = "text/html" }, html end
    local body, err = newApi():getRaindropCache(42, 1024 * 1024)
    eq(err, nil); eq(body, html); eq(#seen, 3)
    assertNoRaindropCredentials()
end)

test("redirect loops and unsafe redirects are refused", function()
    reset()
    stored.extractor_url = ""
    Patch.shim({ _id = 42, link = "https://example.com/loop", cache = {} })
    routes["https://example.com/loop"] = function() return 302, { location = "/loop" } end
    local body, err = newApi():getRaindropCache(42, 1024 * 1024)
    eq(body, nil); contains(err, "too many redirects")
    reset()
    stored.extractor_url = ""
    Patch.shim({ _id = 42, link = "https://example.com/x", cache = {} })
    routes["https://example.com/x"] = function() return 302, { location = "file:///etc/passwd" } end
    body, err = newApi():getRaindropCache(42, 1024 * 1024)
    eq(body, nil); contains(err, "unsafe redirect")
end)

test("PRO copy stays primary; 402 from /cache falls back to the live page", function()
    reset()
    Patch.shim({ _id = 42, link = LINK, cache = { status = "ready" } })
    routes[CACHE] = function() return 200, { ["content-type"] = "text/html" }, "<html>raindrop copy</html>" end
    local body = newApi():getRaindropCache(42, 1024 * 1024)
    eq(body, "<html>raindrop copy</html>"); eq(#seen, 1)
    contains(seen[1].headers.Authorization, "RAINDROP-SECRET")

    routes[CACHE] = function() return 402, { ["content-type"] = "application/json" }, "{}" end
    routes[EXTRACT] = function() return 200, { ["content-type"] = "text/html" }, html end
    for i = #seen, 1, -1 do seen[i] = nil end
    local live, err = newApi():getRaindropCache(42, 1024 * 1024)
    eq(err, nil); eq(live, html); eq(seen[1].url, CACHE); eq(seen[2].url, EXTRACT)
    assertNoRaindropCredentials()
end)

test("401 from Raindrop is reported, not papered over with a live fetch", function()
    reset()
    Patch.shim({ _id = 42, link = LINK, cache = { status = "ready" } })
    routes[CACHE] = function() return 401, {}, "{}" end
    local body, err = newApi():getRaindropCache(42, 1024 * 1024)
    eq(body, nil); assert(err); eq(#seen, 1)
end)

test("file downloads land atomically at the target path", function()
    reset()
    Patch.shim({ _id = 42, link = LINK, cache = {} })
    routes[EXTRACT] = function() return 200, { ["content-type"] = "text/html" }, html end
    local target = os.tmpname()
    os.remove(target)
    local path, err = newApi():downloadRaindropCache(42, target, 1024 * 1024)
    eq(err, nil); eq(path, target)
    local f = assert(io.open(target, "rb")); eq(f:read("*a"), html); f:close()
    assert(not io.open(target .. ".part"), ".part left behind")
    os.remove(target)
end)

test("non-HTML and unreachable pages produce a clear combined error", function()
    reset()
    Patch.shim({ _id = 42, link = "https://example.com/doc.pdf", cache = {} })
    routes["https://example.com/doc.pdf"] = function() return 200, { ["content-type"] = "application/pdf" }, "%PDF" end
    local target = os.tmpname()
    os.remove(target)
    local path, err = newApi():downloadRaindropCache(42, target, 1024 * 1024)
    eq(path, nil)
    contains(err, "extractor:"); contains(err, "not an HTML page (application/pdf)")
    assert(not io.open(target), "partial file left behind")
    assert(not io.open(target .. ".part"), ".part left behind")
end)

test("size limit applies to live fetches", function()
    reset()
    stored.extractor_url = ""
    Patch.shim({ _id = 42, link = LINK, cache = {} })
    routes[LINK] = function() return 200, { ["content-type"] = "text/html" }, string.rep("x", 4096) end
    local body, err = newApi():getRaindropCache(42, 1000)
    eq(body, nil); contains(err, "limit")
end)

test("disabling the feature restores stock behaviour", function()
    reset()
    stored.enabled = false
    local rd = Patch.shim({ _id = 42, link = LINK, cache = { status = "failed" } })
    eq(rd.cache.status, "failed"); eq(Patch.registry[42], nil)
end)

test("relative Location resolution", function()
    local r = Patch.resolveLocation
    eq(r("https://a.com/x/y?q", "z"), "https://a.com/x/z")
    eq(r("https://a.com/x/y", "/z"), "https://a.com/z")
    eq(r("https://a.com/x/y", "//b.com/z"), "https://b.com/z")
    eq(r("https://a.com/x/y", "http://c.com/"), "http://c.com/")
    eq(r("https://a.com/a/b", "../c?x=1"), "https://a.com/c?x=1")
    eq(r("https://a.com/a/b/", "./c/"), "https://a.com/a/b/c/")
    eq(r("https://a.com/a/b", "../../../c"), "https://a.com/c")
    eq(r("https://a.com/a/b", ".."), "https://a.com/")
    eq(r("https://a.com/", "c"), "https://a.com/c")
end)

print(string.format("%d passed, %d failed", passed, failed))
os.exit(failed == 0 and 0 or 1)
