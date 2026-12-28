# Open WebUI, at https://c.wrx.sh.
{
  systemd.tmpfiles.rules = [
    "d /etc/open-webui 0774 root root -"
    "d /var/open-webui/data 0774 root root -"
  ];

  dotfiles.containerApps.open-webui = {
    image = "ghcr.io/open-webui/open-webui:main";
    postgres.enable = true;

    containers.open-webui = {
      port = {
        host = 8080;
        container = 8080;
      };
      environmentFiles = [ "/etc/open-webui/.env" ]; # see open-webui.env.template
      environment = {
        ENV = "prod";
        WEBUI_AUTH = "true";
        ENABLE_SIGNUP = "true";
        ENABLE_LOGIN_FORM = "true";
        DEFAULT_USER_ROLE = "pending";
        ENABLE_MESSAGE_RATING = "false";
        DATABASE_POOL_SIZE = "10";
        ENABLE_OLLAMA_API = "false";
        # These two take memory use from 600 MB to 240 MB
        # https://docs.openwebui.com/tutorials/tips/reduce-ram-usage
        AUDIO_STT_ENGINE = "openai";
        RAG_EMBEDDING_ENGINE = "ollama";
      };
      volumes = [ "/var/open-webui/data:/app/backend/data" ];
    };
  };
}
