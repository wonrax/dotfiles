--[[
Gota live fetch: read and download articles that have no Raindrop web copy.

KOReader user patch. Drop into koreader/patches/ next to an unmodified
gota.koplugin; it hooks the plugin when it loads, so Gota can be upgraded on
its own. Tested against Gota 2.3.0 on KOReader 2026.07.1.

When a bookmark's permanent copy is not ready (free accounts), or /cache fails
with a 4xx such as 402/403/404, the article is fetched live instead:

  1. <extractor_url>/extract?url=<link>  (if an extractor is configured), then
  2. the bookmark's link directly, with a browser-like User-Agent.

Both go through Gota's own transport (_performRequest): the same TLS
verification, size limits, .part files, gzip handling and Trapper
cancellation. The Raindrop token is never sent: requests are built with
include_authorization = false and the transport refuses any Authorization
header. Redirects are followed by hand, at most 5, and only to http(s) URLs
without credentials.

The extractor URL may be plain http when it is reached through a local
forward proxy such as tailscaled's userspace HTTP proxy; WireGuard encrypts
the tailnet hop. Settings live in settings/gota_live_fetch.lua and under
Gota > Configuration > Live fetch.

Known trade-off: a live page can change between downloads, so KOReader's
"hash" sidecar mode may lose the reading position on "Update offline copy".
]]

local userpatch = require("userpatch")
local logger = require("logger")

local PATCH_NAME = "gota-live-fetch"
local TESTED_GOTA_VERSION = "2.3.0"
local MAX_REDIRECTS = 5
local LIVE_REGISTRY_LIMIT = 64
local DEFAULT_MAX_BYTES = 16 * 1024 * 1024
local BROWSER_UA = "Mozilla/5.0 (Linux; Android 14; Kobo) AppleWebKit/537.36 " ..
    "(KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36"
local ACCEPT_HTML = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5"

local DEFAULTS = {
    enabled = true,
    extractor_url = "http://pumpkin:8787",
    extractor_proxy = "http://127.0.0.1:1056",
}

-- ---------------------------------------------------------------- helpers

local function trim(value)
    return (tostring(value or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

-- Returns scheme, authority, path for an absolute http(s) URL without
-- credentials, or nil.
local function parseHttpUrl(url)
    if type(url) ~= "string" or #url > 4096 or url:find("[%c%s\\]") then return nil end
    local scheme, rest = url:match("^([%a][%w+.-]*)://(.*)$")
    if not scheme then return nil end
    scheme = scheme:lower()
    if scheme ~= "http" and scheme ~= "https" then return nil end
    local authority, path = rest:match("^([^/?#]*)(.*)$")
    if not authority or authority == "" or authority:find("@", 1, true) then return nil end
    local host = authority:gsub(":%d*$", "")
    if host == "" or host:find("[^%w%.%-%[%]:]") then return nil end
    return scheme, authority, path
end

local function isHttpUrl(url) return parseHttpUrl(url) ~= nil end

local function resolveLocation(base, location)
    location = trim(location)
    if location == "" then return nil end
    if location:match("^[%a][%w+.-]*:") then return location end
    local scheme, authority, path = parseHttpUrl(base)
    if not scheme then return nil end
    if location:sub(1, 2) == "//" then return scheme .. ":" .. location end
    if location:sub(1, 1) == "/" then return scheme .. "://" .. authority .. location end
    path = (path or ""):gsub("[?#].*$", "")
    local dir = path:match("^(.*/)") or "/"
    local joined, query = (dir .. location):match("^([^?#]*)(.*)$")
    -- RFC 3986 dot-segment removal, enough for real-world redirects.
    local segments = {}
    for segment in joined:sub(2):gmatch("([^/]*)/?") do
        segments[#segments + 1] = segment
    end
    if segments[#segments] == "" then segments[#segments] = nil end
    local out = {}
    for i, segment in ipairs(segments) do
        if segment == ".." then
            if #out > 0 then out[#out] = nil end
            if i == #segments then out[#out + 1] = "" end
        elseif segment == "." then
            if i == #segments then out[#out + 1] = "" end
        else
            out[#out + 1] = segment
        end
    end
    local normalized = "/" .. table.concat(out, "/")
    if joined:sub(-1) == "/" and normalized:sub(-1) ~= "/" then normalized = normalized .. "/" end
    return scheme .. "://" .. authority .. normalized .. query
end

local function urlEncode(value)
    return (tostring(value):gsub("[^%w%-%._~]", function(c)
        return string.format("%%%02X", c:byte())
    end))
end

local function getHeader(headers, name)
    if type(headers) ~= "table" then return nil end
    name = name:lower()
    for key, value in pairs(headers) do
        if type(key) == "string" and key:lower() == name then return value end
    end
    return nil
end

local function mediaType(content_type)
    return trim((tostring(content_type or "")):match("^[^;]*")):lower()
end

local function isHtmlType(content_type)
    local media = mediaType(content_type)
    return media == "text/html" or media == "application/xhtml+xml"
end

local function readPrefix(path, max_bytes)
    local file = path and io.open(path, "rb")
    if not file then return nil end
    local data = file:read(max_bytes)
    file:close()
    return data
end

local function cleanup(transfer)
    if transfer then
        if transfer.temporary_path then os.remove(transfer.temporary_path) end
        if transfer.decoded_path then os.remove(transfer.decoded_path) end
    end
end

local function shortReason(text)
    text = trim((tostring(text or "")):gsub("<[^>]*>", " "):gsub("%s+", " "))
    if #text > 160 then text = text:sub(1, 160) .. "…" end
    return text
end

-- ---------------------------------------------------------------- settings

local Config = { values = nil }

function Config.path()
    local DataStorage = require("datastorage")
    return DataStorage:getSettingsDir() .. "/gota_live_fetch.lua"
end

function Config.load()
    if Config.values then return Config.values end
    local values = {}
    for key, value in pairs(DEFAULTS) do values[key] = value end
    local ok, LuaSettings = pcall(require, "luasettings")
    if ok and LuaSettings then
        local open_ok, store = pcall(LuaSettings.open, LuaSettings, Config.path())
        if open_ok and store then
            Config.store = store
            for key in pairs(DEFAULTS) do
                local stored = store:readSetting(key)
                if stored ~= nil then values[key] = stored end
            end
        end
    end
    Config.values = values
    return values
end

function Config.get(key) return Config.load()[key] end

function Config.set(key, value)
    Config.load()[key] = value
    if Config.store then
        Config.store:saveSetting(key, value)
        Config.store:flush()
    end
end

-- ---------------------------------------------------------------- registry
-- Raindrop id -> { link, live_only }. Filled in the UI process when an
-- article screen is built; the Trapper worker is a fork, so it inherits it.

local registry, registry_order = {}, {}

local function remember(id, link, live_only)
    id = tonumber(id)
    if not id then return end
    if not registry[id] then
        registry_order[#registry_order + 1] = id
        if #registry_order > LIVE_REGISTRY_LIMIT then
            registry[table.remove(registry_order, 1)] = nil
        end
    end
    registry[id] = { link = link, live_only = live_only }
end

-- Marks a full raindrop so Gota's "web copy ready" gates let it through.
local function shim(raindrop)
    if type(raindrop) ~= "table" or not Config.get("enabled") then return raindrop end
    local link = trim(raindrop.link)
    if not isHttpUrl(link) then return raindrop end
    if type(raindrop.cache) ~= "table" then raindrop.cache = {} end
    local cache = raindrop.cache
    if cache.status ~= "ready" or cache.gota_live then
        cache.gota_live_status = cache.gota_live_status or cache.status or "missing"
        cache.gota_live = true
        cache.status = "ready"
        cache.size = nil -- Raindrop's size is for a copy that does not exist
    end
    remember(raindrop._id, link, cache.gota_live == true)
    return raindrop
end

-- ---------------------------------------------------------------- transport

local function makeTransport(real_tls, source)
    local http = require("socket.http")
    local socketutil = require("socketutil")
    local transport = setmetatable({}, { __index = real_tls })
    function transport.request(_, request)
        local headers = request.headers or {}
        request.headers = headers
        for key in pairs(headers) do
            local lower = key:lower()
            if lower == "authorization" or lower == "cookie" or lower == "content-type" then
                headers[key] = nil
            end
        end
        headers["User-Agent"] = source.user_agent
        headers["Accept"] = ACCEPT_HTML
        headers["Accept-Language"] = "en-US,en;q=0.8"
        if source.block_timeout then
            socketutil:set_timeout(source.block_timeout, source.total_timeout)
        end
        if request.url:sub(1, 8):lower() == "https://" then
            -- Full Gota TLS policy: chain + SAN verified before HTTP is sent.
            return real_tls.request(real_tls, request)
        end
        real_tls.validation_observed = false
        real_tls.last_error_was_verification = false
        request.proxy = source.proxy
        return http.request(request)
    end
    return transport
end

local Compression

-- One logical fetch, following redirects. Returns what API:makeRequest
-- returns: result, error, status, headers, transient.
local function fetchOnce(api, source, request_options)
    Compression = Compression or require("gota_compression")
    local options = {}
    for key, value in pairs(request_options or {}) do options[key] = value end
    options.max_response_bytes = options.max_response_bytes or DEFAULT_MAX_BYTES
    local mode = options.response_mode == "file" and "file" or "text"
    options.response_mode = mode

    local url = source.url
    local client = setmetatable({ tls = makeTransport(api.tls, source) }, { __index = api })

    for _ = 0, MAX_REDIRECTS do
        local payload, err, status, headers, _, _, transfer =
            client:_performRequest(url, "GET", nil, false, true, options)
        if not payload then
            cleanup(transfer)
            return nil, err or "request failed", status
        end
        status = tonumber(status)

        if status and status >= 300 and status < 400 then
            cleanup(transfer)
            local next_url = resolveLocation(url, getHeader(headers, "Location"))
            if not next_url or not isHttpUrl(next_url) then
                return nil, "refused an unsafe redirect", status
            end
            url = next_url
        elseif not status or status < 200 or status > 299 then
            local body = mode == "file" and transfer and readPrefix(transfer.temporary_path, 512)
                or (type(payload) == "string" and payload:sub(1, 512)) or ""
            cleanup(transfer)
            local reason = shortReason(body)
            return nil, "HTTP " .. tostring(status) .. (reason ~= "" and (": " .. reason) or ""), status
        else
            local content_type = getHeader(headers, "Content-Type")
            if content_type and not isHtmlType(content_type) then
                cleanup(transfer)
                return nil, "not an HTML page (" .. mediaType(content_type) .. ")", 422
            end

            local encoding = trim(getHeader(headers, "Content-Encoding")):lower()
            local gzip_magic
            if mode == "file" then
                local head = readPrefix(transfer.temporary_path, 2) or ""
                gzip_magic = head:byte(1) == 31 and head:byte(2) == 139
            else
                gzip_magic = payload:byte(1) == 31 and payload:byte(2) == 139
            end
            if encoding == "gzip" or encoding == "x-gzip" or
               ((encoding == "" or encoding == "identity") and gzip_magic) then
                if mode == "file" then
                    transfer.decoded_path = transfer.temporary_path .. ".decoded"
                    local decoded, decode_error, too_large = Compression.inflateGzipFile(
                        transfer.temporary_path, transfer.decoded_path, options.max_response_bytes)
                    if not decoded then
                        cleanup(transfer)
                        return nil, too_large and "page exceeds the configured size limit"
                            or ("could not decode gzip: " .. tostring(decode_error))
                    end
                    os.remove(transfer.temporary_path)
                    os.rename(transfer.decoded_path, transfer.temporary_path)
                    transfer.decoded_path = nil
                else
                    local decoded, decode_error, too_large =
                        Compression.inflateGzipString(payload, options.max_response_bytes)
                    if not decoded then
                        return nil, too_large and "page exceeds the configured size limit"
                            or ("could not decode gzip: " .. tostring(decode_error))
                    end
                    payload = decoded
                end
            elseif encoding ~= "" and encoding ~= "identity" then
                cleanup(transfer)
                return nil, "unsupported content encoding " .. encoding
            end

            if mode == "file" then
                local size = 0
                local file = io.open(transfer.temporary_path, "rb")
                if file then size = file:seek("end") or 0; file:close() end
                if size == 0 then
                    cleanup(transfer)
                    return nil, "empty response"
                end
                local renamed, rename_error = os.rename(transfer.temporary_path, transfer.target_path)
                if not renamed then
                    cleanup(transfer)
                    return nil, "could not finalize download: " .. tostring(rename_error)
                end
                return transfer.target_path, nil, status, headers
            end
            if payload == "" then return nil, "empty response" end
            return payload, nil, status, headers
        end
    end
    return nil, "too many redirects", 310
end

local function liveFetch(api, link, request_options)
    local sources = {}
    local extractor = trim(Config.get("extractor_url")):gsub("/+$", "")
    if extractor ~= "" and isHttpUrl(extractor) then
        local proxy = trim(Config.get("extractor_proxy"))
        local is_http = extractor:sub(1, 7):lower() == "http://"
        sources[#sources + 1] = {
            name = "extractor",
            url = extractor .. "/extract?url=" .. urlEncode(link),
            user_agent = "KOReader-Gota-LiveFetch/1.0",
            -- LuaSocket can only proxy plain HTTP (no CONNECT for TLS).
            proxy = (is_http and proxy ~= "") and proxy or nil,
            -- Firecrawl can take a while before the first byte arrives.
            block_timeout = 60,
            total_timeout = 120,
        }
    end
    sources[#sources + 1] = {
        name = "direct",
        url = link,
        user_agent = BROWSER_UA,
        block_timeout = 20,
        total_timeout = 90,
    }

    local errors = {}
    for _, source in ipairs(sources) do
        logger.info(PATCH_NAME .. ": fetching via", source.name, source.url)
        local result, err = fetchOnce(api, source, request_options)
        if result ~= nil then return result, nil, 200, {} end
        logger.warn(PATCH_NAME .. ":", source.name, "failed:", err)
        errors[#errors + 1] = source.name .. ": " .. tostring(err)
    end
    -- No status: Gota must not retry a whole live chain as "transient".
    return nil, "Live fetch failed (" .. table.concat(errors, "; ") .. ")", nil, nil, false
end

-- Raindrop answered, but not with a usable copy: worth trying the live page.
local function shouldFallBack(result, status)
    if result ~= nil or not status then return false end
    if status == 401 or status == 429 then return false end
    return (status >= 400 and status < 500) or (status >= 200 and status < 300)
end

-- ---------------------------------------------------------------- menu

local function showInput(title, current, hint, on_save)
    local UIManager = require("ui/uimanager")
    local InputDialog = require("ui/widget/inputdialog")
    local dialog
    dialog = InputDialog:new{
        title = title,
        input = current or "",
        input_hint = hint,
        buttons = { {
            { text = "Cancel", id = "close", callback = function() UIManager:close(dialog) end },
            { text = "Save", is_enter_default = true, callback = function()
                local value = trim(dialog:getInputText())
                local ok, message = on_save(value)
                UIManager:close(dialog)
                if not ok and message then
                    local InfoMessage = require("ui/widget/infomessage")
                    UIManager:show(InfoMessage:new{ text = message })
                end
            end },
        } },
    }
    UIManager:show(dialog)
    dialog:onShowKeyboard()
end

local function menuItem()
    return {
        text = "Live fetch (no web copy)",
        sub_item_table = {
            {
                text = "Fetch live page when web copy is missing",
                checked_func = function() return Config.get("enabled") == true end,
                callback = function() Config.set("enabled", not Config.get("enabled")) end,
            },
            {
                text_func = function()
                    local url = trim(Config.get("extractor_url"))
                    return "Extractor: " .. (url ~= "" and url or "none (direct fetch)")
                end,
                keep_menu_open = true,
                callback = function(touchmenu)
                    showInput("Article extractor URL", Config.get("extractor_url"),
                        "http://host:8787 (empty = direct fetch only)", function(value)
                            if value ~= "" and not isHttpUrl(value) then
                                return false, "Must be an http(s) URL without credentials."
                            end
                            Config.set("extractor_url", (value:gsub("/+$", "")))
                            if touchmenu then touchmenu:updateItems() end
                            return true
                        end)
                end,
            },
            {
                text_func = function()
                    local proxy = trim(Config.get("extractor_proxy"))
                    return "Extractor proxy: " .. (proxy ~= "" and proxy or "none")
                end,
                keep_menu_open = true,
                callback = function(touchmenu)
                    showInput("HTTP proxy for the extractor", Config.get("extractor_proxy"),
                        "http://127.0.0.1:1056 (tailscale userspace)", function(value)
                            if value ~= "" and not value:match("^http://[^/@%s]+$") then
                                return false, "Use http://host:port, or leave empty."
                            end
                            Config.set("extractor_proxy", value)
                            if touchmenu then touchmenu:updateItems() end
                            return true
                        end)
                end,
            },
        },
    }
end

-- ---------------------------------------------------------------- install

local function install(Gota)
    local ok_api, API = pcall(require, "gota_api")
    local ok_am, ArticleManager = pcall(require, "gota_article_manager")
    local ok_ui, UIBuilder = pcall(require, "gota_ui_builder")
    if not (ok_api and ok_am and ok_ui) then
        logger.warn(PATCH_NAME .. ": Gota modules not found; patch disabled")
        return false
    end
    if API.__gota_live_fetch then return true end

    local required = {
        { API, "makeRequest" }, { API, "_performRequest" },
        { ArticleManager, "loadFullArticle" }, { ArticleManager, "reloadArticle" },
        { UIBuilder, "buildArticleMenu" },
    }
    for _, pair in ipairs(required) do
        if type(pair[1][pair[2]]) ~= "function" then
            logger.warn(PATCH_NAME .. ": Gota no longer has", pair[2], "- patch disabled")
            return false
        end
    end
    local ok_version, Version = pcall(require, "gota_version")
    local version = ok_version and type(Version) == "table" and
        (Version.version or tostring(Version.user_agent or ""):match("/([%d%.]+)$"))
    if version and version ~= TESTED_GOTA_VERSION then
        logger.warn(PATCH_NAME .. ": tested with Gota", TESTED_GOTA_VERSION, "but found", version)
    end
    API.__gota_live_fetch = true

    local orig_makeRequest = API.makeRequest
    function API:makeRequest(endpoint, method, body, request_options)
        local id = type(endpoint) == "string" and endpoint:match("^/raindrop/(%d+)/cache$")
        local entry = id and registry[tonumber(id)]
        if not entry or not Config.get("enabled") then
            return orig_makeRequest(self, endpoint, method, body, request_options)
        end
        if not entry.live_only then
            local result, err, status, headers, transient =
                orig_makeRequest(self, endpoint, method, body, request_options)
            if not shouldFallBack(result, status) then
                return result, err, status, headers, transient
            end
            logger.info(PATCH_NAME .. ": Raindrop copy unavailable (", status, err, "), going live")
        end
        return liveFetch(self, entry.link, request_options)
    end

    local orig_loadFullArticle = ArticleManager.loadFullArticle
    function ArticleManager:loadFullArticle(raindrop)
        local result, err = orig_loadFullArticle(self, raindrop)
        return shim(result), err
    end

    local orig_reloadArticle = ArticleManager.reloadArticle
    function ArticleManager:reloadArticle(raindrop_id, on_success_callback)
        return orig_reloadArticle(self, raindrop_id, function(raindrop, ...)
            return on_success_callback(shim(raindrop), ...)
        end)
    end

    local orig_buildArticleMenu = UIBuilder.buildArticleMenu
    function UIBuilder:buildArticleMenu(raindrop, cache_available, callbacks, offline_state)
        local items = orig_buildArticleMenu(self, raindrop, cache_available, callbacks, offline_state)
        if type(items) == "table" and raindrop and raindrop.cache and raindrop.cache.gota_live then
            local via = trim(Config.get("extractor_url")) ~= "" and "extractor" or "direct fetch"
            items[#items + 1] = {
                text = "No Raindrop web copy — reading live page (" .. via .. ")",
                enabled = false,
                select_enabled = false,
            }
        end
        return items
    end

    if Gota and type(Gota.getSubMenuItems) == "function" and not Gota.__gota_live_menu then
        Gota.__gota_live_menu = true
        local _ = require("gota_gettext")
        local configuration_label = _("Configuration")
        local orig_getSubMenuItems = Gota.getSubMenuItems
        function Gota:getSubMenuItems(...)
            local items = orig_getSubMenuItems(self, ...)
            local target
            for _, item in ipairs(items or {}) do
                if type(item.sub_item_table) == "table" then
                    target = item
                    if item.text == configuration_label then break end
                end
            end
            if target then table.insert(target.sub_item_table, menuItem()) end
            return items
        end
    end

    logger.info(PATCH_NAME .. ": installed")
    return true
end

userpatch.registerPatchPluginFunc("gota", function(plugin)
    local ok, err = pcall(install, plugin)
    if not ok then logger.err(PATCH_NAME .. ": install failed:", err) end
end)

-- Exposed for tests only.
return {
    install = install,
    shim = shim,
    Config = Config,
    registry = registry,
    resolveLocation = resolveLocation,
    isHttpUrl = isHttpUrl,
    shouldFallBack = shouldFallBack,
}
