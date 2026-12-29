return {
  { -- LSP Configuration & Plugins
    'neovim/nvim-lspconfig',
    dependencies = {
      -- NOTE: currently disabled to use noice.nvim because it looks better
      -- Useful status updates for LSP.
      -- NOTE: `opts = {}` is the same as calling `require('fidget').setup({})`
      -- { 'j-hui/fidget.nvim', opts = {
      --   notification = {
      --     window = {
      --       winblend = 0,
      --     },
      --   },
      -- } },

      {
        'folke/lazydev.nvim',
        ft = 'lua',
        opts = {
          library = {
            -- See the configuration section for more details
            -- Load luvit types when the `vim.uv` word is found
            { path = '${3rd}/luv/library', words = { 'vim%.uv' } },
            'lazy.nvim',
          },
        },
      },
    },
    config = function()
      local capabilities = vim.lsp.protocol.make_client_capabilities()
      capabilities = require('blink.cmp').get_lsp_capabilities(capabilities)

      local servers = {
        lua_ls = {
          settings = {
            Lua = {
              runtime = {
                version = 'LuaJIT',
              },
              completion = {
                callSnippet = 'Replace',
              },
              -- You can toggle below to ignore Lua_LS's noisy `missing-fields` warnings
              -- diagnostics = { disable = { 'missing-fields' } },
              workspace = {
                checkThirdParty = true,
                library = {
                  vim.env.VIMRUNTIME,
                  '${3rd}/luv/library',
                },
              },
            },
          },
        },
        ltex_plus = {
          settings = {
            ltex = {
              configurationTarget = {
                dictionary = 'workspaceFolderExternalFile',
                disabledRules = 'workspaceFolderExternalFile',
                hiddenFalsePositives = 'workspaceFolderExternalFile',
              },
            },
          },
        },
      }

      -- nvim-java needs to be setup before lspconfig
      -- uncomment this if you are using java 🤮 otherwise keep it commented so
      -- that it doesn't bloat my setup
      -- require('java').setup()

      -- Applies to every server, including the ones without settings above
      vim.lsp.config('*', { capabilities = capabilities })

      for server_name, server in pairs(servers) do
        -- This handles overriding only values explicitly passed
        -- by the server configuration above. Useful when disabling
        -- certain features of an LSP (for example, turning off formatting for tsserver)
        server.on_attach = function()
          if server_name == 'ltex_plus' then
            require('ltex_extra').setup()
          end
        end
        vim.lsp.config(server_name, server)
      end

      -- features/neovim/home.nix installs these, except pyright, which comes from the
      -- project's devshell. ltex_plus is noisy, so it's left out: start it on demand with
      -- `:lsp enable ltex_plus`.
      vim.lsp.enable { 'jsonls', 'lua_ls', 'nil_ls', 'pyright', 'ts_ls' }

      -- NOTE: disabled to use haskell-tools.nvim
      -- NOTE: that on first install and first invocation (e.g. hls --version),
      -- hls might take a comically long time to run for some reason thus it
      -- might seem like the language server in neovim don't work. Just run
      -- some hls command, wait for it to complete and then open the haskell
      -- project again
      -- require('lspconfig')['hls'].setup {
      --   capabilities = capabilities,
      --   filetypes = { 'haskell', 'lhaskell', 'cabal' },
      -- }
    end,
  },
}
