{ pkgs, ... }:
{
  services.caddy = {
    enable = true;
    configFile = ./Caddyfile;
    package = pkgs.caddy.withPlugins {
      plugins = [ "github.com/mholt/caddy-l4@v0.1.1" ];
      hash = "sha256-rUuUxT0LkmY6ZMaxqIK0ZPrszKelC97gynNy5PoHGqo=";
    };
  };

  networking.firewall.allowedTCPPorts = [
    80
    443
  ];
}
