return {
  { -- Highlight, edit, and navigate code
    'nvim-treesitter/nvim-treesitter',
    branch = 'main',
    lazy = false, -- It doesn't support lazy loading
    build = ':TSUpdate',
    config = function()
      -- Does nothing for parsers that are already installed
      require('nvim-treesitter').install {
        'bash',
        'html',
        'lua',
        'luadoc',
        'vim',
        'vimdoc',
        'haskell',
        'rust',
        'go',
        'javascript',
        'typescript',
        'tsx',
        'css',
        'scss',
        'regex',
        'python',
        'nix',
        'markdown',
        'markdown_inline',
      }

      vim.treesitter.language.register('markdown', 'mdx')

      vim.api.nvim_create_autocmd('FileType', {
        group = vim.api.nvim_create_augroup('treesitter-start', { clear = true }),
        callback = function(event)
          -- Fails when there is no parser for this filetype
          if not pcall(vim.treesitter.start, event.buf) then
            return
          end

          local lang = vim.treesitter.language.get_lang(event.match)
          if lang and vim.treesitter.query.get(lang, 'indents') then
            vim.bo[event.buf].indentexpr = "v:lua.require'nvim-treesitter'.indentexpr()"
          end

          -- Grow and shrink the selection by syntax node. Neovim's own mappings for
          -- this are `an` and `in`, which mini.ai replaces, so call what they call.
          local select = require 'vim.treesitter._select'
          vim.keymap.set('x', 'v', function()
            select.select_parent(vim.v.count1)
          end, { buffer = event.buf, desc = 'Grow selection to the parent node' })
          vim.keymap.set('x', 'V', function()
            select.select_child(vim.v.count1)
          end, { buffer = event.buf, desc = 'Shrink selection to the child node' })
        end,
      })
    end,
  },
}
