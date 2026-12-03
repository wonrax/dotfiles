{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.article-extractor;
in
{
  options.services.article-extractor = {
    enable = lib.mkEnableOption "the article-extractor HTTP service";

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ./package.nix { };
      defaultText = lib.literalExpression "pkgs.callPackage ./package.nix { }";
    };

    listenAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1:8787";
      example = ":8787";
      description = "host:port to listen on. Use the firewall to scope who can reach it.";
    };

    openFirewallOn = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [ "tailscale0" ];
      description = "Interfaces on which to open the listen port.";
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "File with secrets such as FIRECRAWL_API_KEY=...";
    };

    settings = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      example = {
        MAX_BYTES = "10485760";
        TIMEOUT_S = "20";
      };
      description = "Extra environment variables (MAX_BYTES, TIMEOUT_S, FIRECRAWL_TIMEOUT_S, CACHE_TTL_H, MIN_TEXT_CHARS, ...).";
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.services.article-extractor = {
      description = "Article extractor for KOReader";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      environment = {
        LISTEN_ADDR = cfg.listenAddress;
      } // cfg.settings;
      serviceConfig = {
        ExecStart = lib.getExe cfg.package;
        EnvironmentFile = lib.optional (cfg.environmentFile != null) cfg.environmentFile;
        CacheDirectory = "article-extractor";
        Restart = "on-failure";
        RestartSec = 5;

        DynamicUser = true;
        CapabilityBoundingSet = "";
        NoNewPrivileges = true;
        PrivateDevices = true;
        PrivateTmp = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        ProtectClock = true;
        ProtectHostname = true;
        RestrictAddressFamilies = [ "AF_INET" "AF_INET6" "AF_UNIX" ];
        RestrictNamespaces = true;
        LockPersonality = true;
        MemoryDenyWriteExecute = true;
        SystemCallArchitectures = "native";
        SystemCallFilter = [ "@system-service" "~@privileged" ];
        MemoryMax = "256M";
      };
    };

    networking.firewall.interfaces = lib.genAttrs cfg.openFirewallOn (_: {
      allowedTCPPorts = [ (lib.toInt (lib.last (lib.splitString ":" cfg.listenAddress))) ];
    });
  };
}
