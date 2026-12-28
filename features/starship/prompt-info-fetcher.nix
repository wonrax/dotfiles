# Fetches what the prompt shows from the network: PR reviews, the weather and so on.
{ writeShellScriptBin, nushell }:
writeShellScriptBin "fetch-starship-prompt-info" ''
  ${nushell}/bin/nu ${./fetch-starship-prompt-info.nu}
''
