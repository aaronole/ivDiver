"""
Shared branding for the ivDiver apps (ivDiver and metaDiver): the Cramorant
logo and the page-title helpers. Kept as code (not an image file) so the
whole repo can be edited as text in GitHub.

Palette (also set in style.css and .streamlit/config.toml), taken from Cramorant:
  medium blue  #0672ba   chips, tiles, buttons, selected controls
  dark blue    #05508a   titles and accents
"""

import base64
import html
import io

LOGO_B64 = (
    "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"
)


def logo_bytes():
    return base64.b64decode(LOGO_B64)


def favicon():
    """PIL image for st.set_page_config(page_icon=...); falls back to a symbol."""
    try:
        from PIL import Image

        return Image.open(io.BytesIO(logo_bytes()))
    except Exception:
        return "◆"


def brand_html(title, subtitle=None):
    """Logo + app title (+ optional small tagline), side by side."""
    tag = (
        f'<div class="app-tag">{html.escape(subtitle)}</div>' if subtitle else ""
    )
    return (
        f'<div class="brand{" has-tag" if subtitle else ""}">'
        f'<img class="brand-logo" alt="" src="data:image/png;base64,{LOGO_B64}">'
        f'<div><h1 class="app-title">{html.escape(title)}</h1>{tag}</div>'
        "</div>"
    )
