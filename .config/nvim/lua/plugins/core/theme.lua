local colorscheme_file = vim.fn.stdpath 'state' .. '/current_colorscheme'

-- Every open Neovim saves at the same moment when the system theme changes. Renaming a
-- finished file into place keeps them from writing over parts of each other's text.
local function save_current_colorscheme()
  local tmp = colorscheme_file .. '.' .. vim.fn.getpid()
  vim.fn.writefile({ vim.g.colors_name }, tmp)
  assert(vim.uv.fs_rename(tmp, colorscheme_file))
end

local function load_last_colorscheme()
  local f = io.open(colorscheme_file, 'r')
  if not f then
    return
  end

  local colorscheme = f:read()
  f:close()

  -- If the saved name is bad, auto-dark-mode sets the right colorscheme in a moment
  if colorscheme then
    pcall(vim.cmd.colorscheme, colorscheme)
  end
end

return {
  {
    'EdenEast/nightfox.nvim',
    opts = {
      options = {
        transparent = true,
        styles = { -- Style to be applied to different syntax groups
          comments = 'italic', -- Value is any valid attr-list value `:help attr-list`
          conditionals = 'NONE',
          constants = 'NONE',
          functions = 'NONE',
          keywords = 'NONE',
          numbers = 'NONE',
          operators = 'NONE',
          strings = 'NONE',
          types = 'NONE',
          variables = 'NONE',
        },
      },
      palettes = {
        dayfox = {
          -- BG color for current line selection
          bg3 = '#ebe7e1',
        },
        nightfox = {
          -- BG color for current line selection
          bg3 = '#2c2c47',
        },
      },
      groups = {
        all = {
          -- The two below set the bg color for the floating windows to be
          -- transparent
          NormalFloat = { link = 'Normal' },
          FloatBorder = { bg = 'None' },
        },
      },
    },
    lazy = false, -- make sure we load this during startup if it is your main colorscheme
    config = function(_, opts)
      require('nightfox').setup(opts)

      vim.api.nvim_create_autocmd('ColorScheme', {
        pattern = '*',
        callback = function()
          local pallete = require('palette').load_current_theme_palette()
          vim.api.nvim_set_hl(0, 'LspInlayHint', { fg = pallete.bg4, bg = 'NONE' })
        end,
      })

      -- Prevents the transition from default themes to target theme from
      -- causing flashes on startup
      load_last_colorscheme()
    end,
  },

  {
    'projekt0n/github-nvim-theme',
    priority = 1000, -- make sure to load this before all the other start plugins
    lazy = true,
    enabled = false,
    config = function()
      require('github-theme').setup {
        options = {
          -- Compiled file's destination location
          hide_end_of_buffer = true, -- Hide the '~' character at the end of the buffer for a cleaner look
          hide_nc_statusline = true, -- Override the underline style for non-active statuslines
          transparent = true, -- Disable setting background
          terminal_colors = true, -- Set terminal colors (vim.g.terminal_color_*) used in `:terminal`
          dim_inactive = true, -- Non focused panes set to alternative background
          module_default = true, -- Default enable value for modules
          styles = { -- Style to be applied to different syntax groups
            comments = 'italic', -- Value is any valid attr-list value `:help attr-list`
            functions = 'NONE',
            keywords = 'NONE',
            variables = 'NONE',
            conditionals = 'NONE',
            constants = 'NONE',
            numbers = 'NONE',
            operators = 'NONE',
            strings = 'NONE',
            types = 'NONE',
          },
          inverse = { -- Inverse highlight for different types
            match_paren = false,
            visual = false,
            search = false,
          },
          darken = { -- Darken floating windows and sidebar-like windows
            floats = true,
            sidebars = {
              enabled = true,
            },
          },
        },
        palettes = {},
      }

      -- NOTE: We don't need to set the colorscheme here, as it is done automatically
      -- by the `auto-dark-mode` plugin. Setting the colorscheme here could cause
      -- theme flashing on startup if the auto-dark-mode plugin is enabled.
      -- vim.cmd 'colorscheme github_light'
    end,
  },

  {
    'f-person/auto-dark-mode.nvim',
    config = function()
      require('auto-dark-mode').setup {
        fallback = 'light',
        update_interval = 1000,
        set_dark_mode = function()
          vim.cmd 'colorscheme nightfox'
          save_current_colorscheme()
        end,
        set_light_mode = function()
          vim.cmd 'colorscheme dayfox'
          save_current_colorscheme()
        end,
      }
    end,
    lazy = false,
  },
}
