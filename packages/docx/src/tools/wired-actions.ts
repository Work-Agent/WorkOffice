// ─── 已接线的 Agent 动作（从 ai/tools.ts 等工具定义静态整理） ─────────
//
// 这些动作需要 App 会话内的 accessor；页面通过 window.__docx.agentAccess()
// 交给 command-batch 的 executeTool。不要从浏览器模块动态导入：引擎是 Node bundle。
// 注意：描述里的 PAPER_SIZES / LENGTH_HINT / STYLE_TYPES 等常量已展开为字面量。

import type { ActionCommand } from './commands.generated'

export const WIRED_ACTIONS: ActionCommand[] = [
  {
      name: 'reply_comment',
      description:
        'Add a reply to a comment thread: after completing a requested change (summarize what changed), or to answer/ask back when the comment is a question or is ambiguous.',
      parameters: {
        type: 'object',
        properties: {
          parentId: { type: 'string', description: 'id of the comment thread to reply to' },
          text: { type: 'string', description: 'reply text' },
        },
        required: ['parentId', 'text'],
      },
    },
  {
      name: 'resolve_comment',
      description:
        'Mark a comment thread as resolved. Only after the requested change was applied (reply first), or when the user explicitly asked to resolve.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'id of the comment thread to resolve' },
        },
        required: ['id'],
      },
    },
  {
      name: 'insert_footnote',
      description:
        'Add a footnote: a superscript reference mark goes into the block (right after afterText, else at its end) and the note text prints at the bottom of that page. Use for sources, asides and clarifications the user asks to footnote.',
      parameters: {
        type: 'object',
        properties: {
          blockIndex: { type: 'integer', description: 'block that gets the reference mark' },
          afterText: {
            type: 'string',
            description: 'exact text in that block the mark follows; omitted = end of the block',
          },
          text: { type: 'string', description: 'the note text (\\n separates paragraphs)' },
        },
        required: ['blockIndex', 'text'],
      },
    },
  {
      name: 'insert_endnote',
      description:
        'Add an endnote (same as insert_footnote, but the text collects at the end of the document). Use when the document already uses endnotes or the user asks for them.',
      parameters: {
        type: 'object',
        properties: {
          blockIndex: { type: 'integer', description: 'block that gets the reference mark' },
          afterText: {
            type: 'string',
            description: 'exact text in that block the mark follows; omitted = end of the block',
          },
          text: { type: 'string', description: 'the note text (\\n separates paragraphs)' },
        },
        required: ['blockIndex', 'text'],
      },
    },
  {
      name: 'delete_note',
      description:
        'Remove a footnote or endnote together with its reference mark; ids from read_notes.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['footnote', 'endnote'] },
          id: { type: 'string', description: 'note id from read_notes' },
        },
        required: ['kind', 'id'],
      },
    },
  {
      name: 'edit_note',
      description:
        'Change the text of an existing footnote or endnote in place (findReplace inside the note): the note keeps its id, reference mark and formatting. Use for a typo or a citation fix instead of delete_note + insert_footnote.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['footnote', 'endnote'],
            description: 'omit when the id is unambiguous across footnotes and endnotes',
          },
          id: { type: 'string', description: 'note id from read_notes' },
          find: { type: 'string', description: 'exact text inside the note to replace' },
          replace: { type: 'string', description: 'replacement text ("" deletes the match)' },
          matchCase: { type: 'boolean', description: 'defaults to true' },
        },
        required: ['id', 'find', 'replace'],
      },
    },
  {
      name: 'add_comment',
      description:
        'Start a new comment thread on a block or on an exact text span inside it, without changing the document: review notes, questions, suggestions the user should decide on.',
      parameters: {
        type: 'object',
        properties: {
          blockIndex: { type: 'integer', description: 'block to annotate' },
          text: {
            type: 'string',
            description:
              'exact text inside the block to anchor the comment to; omitted = the whole block',
          },
          occurrence: {
            type: 'integer',
            description: 'which match to anchor when text occurs more than once (1 = first)',
          },
          comment: { type: 'string', description: 'comment body; \\n starts a new paragraph' },
          author: { type: 'string', description: 'author name; default: the AI author' },
          initials: { type: 'string', description: 'author initials shown in the margin' },
        },
        required: ['blockIndex', 'comment'],
      },
    },
  {
      name: 'delete_comment',
      description:
        'Delete a comment. A thread root with replies is refused unless withReplies is true; a reply id deletes just that reply.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'id of the comment to delete' },
          withReplies: {
            type: 'boolean',
            description: 'also delete the replies of a thread root (default false)',
          },
        },
        required: ['id'],
      },
    },
  {
      name: 'set_header_footer',
      description:
        'Set the page header or footer text (the current contents are listed in the message context). Plain text; \\n separates lines; the tokens {PAGE} and {NUMPAGES} become live page-number fields; an empty string clears the text. ' +
        'Per-line alignment/styling of the existing header/footer is preserved; images in it are untouched. view "first"/"even" writes the different-first-page / even-page variant (enabling that setting if needed).',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['header', 'footer'] },
          text: {
            type: 'string',
            description: 'new text; \\n between lines; may contain {PAGE} / {NUMPAGES}; "" clears',
          },
          view: {
            type: 'string',
            enum: ['default', 'first', 'even'],
            description: 'which variant to write (default when omitted)',
          },
        },
        required: ['kind', 'text'],
      },
    },
  {
    name: 'set_page_setup',
    description:
      'Change paper size, orientation, margins, text columns, the different-first-page flag or page numbering of the document or of one section (the message context lists the sections). ' +
      'Only the fields given change. Lengths take a unit suffix (cm, mm, in, pt) or twips. Setting the orientation alone swaps the current width and height.',
    parameters: {
      type: 'object',
      properties: {
        section: {
          type: 'integer',
          description:
            'section index (0-based) to change; omit with blockIndex omitted = every section',
        },
        blockIndex: {
          type: 'integer',
          description: 'change the section that contains this block index',
        },
        paper: {
          type: 'string',
          description: 'named size: A3, A4, A5, B5, Letter, Legal, Tabloid',
        },
        width: { type: ['string', 'number'], description: 'custom page width, a number of twips or a string with a unit: "2.54cm", "1in", "72pt", "10mm"' },
        height: { type: ['string', 'number'], description: 'custom page height, a number of twips or a string with a unit: "2.54cm", "1in", "72pt", "10mm"' },
        orientation: { type: 'string', enum: ['portrait', 'landscape'] },
        margins: {
          type: 'object',
          description: 'any of top, right, bottom, left, header, footer, gutter; each a number of twips or a string with a unit: "2.54cm", "1in", "72pt", "10mm"',
          properties: {
            top: { type: ['string', 'number'] },
            right: { type: ['string', 'number'] },
            bottom: { type: ['string', 'number'] },
            left: { type: ['string', 'number'] },
            header: { type: ['string', 'number'], description: 'header distance from the page top' },
            footer: {
              type: ['string', 'number'],
              description: 'footer distance from the page bottom',
            },
            gutter: { type: ['string', 'number'], description: 'extra binding margin' },
          },
        },
        columns: {
          type: 'object',
          description: 'text columns of the section',
          properties: {
            count: { type: 'integer', description: '1-12' },
            spacing: {
              type: ['string', 'number'],
              description: 'gap between columns, a number of twips or a string with a unit: "2.54cm", "1in", "72pt", "10mm"',
            },
          },
          required: ['count'],
        },
        titlePg: {
          type: 'boolean',
          description: 'different first page (own header/footer on the first page of the section)',
        },
        pageNumberStart: {
          type: ['integer', 'null'],
          description:
            'restart page numbering at this value; null = continue from the previous section',
        },
        pageNumberFormat: {
          type: 'string',
          description: 'decimal, lowerRoman, upperRoman, lowerLetter, upperLetter, ...',
        },
      },
    },
  },
  {
    name: 'insert_section_break',
    description:
      'Insert a section break after a block so the blocks after it form a new section with its own page setup, headers and footers (the new section starts as a copy of the current one; change it with set_page_setup afterwards). ' +
      'type nextPage starts the new section on a new page, continuous keeps the flow (needed for column changes mid-page), evenPage / oddPage start on the next even / odd page.',
    parameters: {
      type: 'object',
      properties: {
        afterBlockIndex: {
          type: 'integer',
          description: 'the break goes after this block index; -1 = before the first block',
        },
        type: {
          type: 'string',
          enum: ['nextPage', 'continuous', 'evenPage', 'oddPage'],
          description: 'default nextPage',
        },
      },
      required: ['afterBlockIndex'],
    },
  },
  {
    name: 'define_style',
    description:
      'Create a style or change the definition of an existing one (paragraph, character or table style in styles.xml). Only the fields given change; everything else the style already defines is kept. ' +
      'Paragraphs using the style pick the change up automatically. Use apply_style (or the applyStyle op) to put a style on paragraphs. Existing style ids are listed by list_styles / in the tool output.',
    parameters: {
      type: 'object',
      properties: {
        styleId: {
          type: 'string',
          description: 'style id (letters, digits, - and _; e.g. "Heading1", "Quote", "MyCallout")',
        },
        name: { type: 'string', description: 'display name (defaults to the id when creating)' },
        type: {
          type: 'string',
          enum: ['paragraph', 'character', 'table'],
          description: 'when creating (default paragraph); an existing style keeps its type',
        },
        basedOn: {
          type: ['string', 'null'],
          description: 'parent style id to inherit from; null removes the inheritance',
        },
        next: {
          type: ['string', 'null'],
          description:
            'style of the paragraph created by Enter at the end of a paragraph in this style',
        },
        quickFormat: { type: 'boolean', description: 'show in the quick style gallery' },
        paragraph: {
          type: 'object',
          description: 'paragraph formatting (paragraph and table styles)',
          properties: {
            align: { type: ['string', 'null'], enum: ['left', 'center', 'right', 'justify', null] },
            spaceBefore: {
              type: ['number', 'string', 'null'],
              description: 'space before, a length like "0.5in", "1.27cm", "12pt" (bare numbers are points), or null to clear',
            },
            spaceAfter: {
              type: ['number', 'string', 'null'],
              description: 'space after, a length like "0.5in", "1.27cm", "12pt" (bare numbers are points), or null to clear',
            },
            lineSpacing: {
              type: ['number', 'null'],
              description: 'line spacing as a multiple of single (1, 1.15, 1.5, 2)',
            },
            indentLeft: { type: ['number', 'string', 'null'], description: 'a length like "0.5in", "1.27cm", "12pt" (bare numbers are points), or null to clear' },
            indentRight: { type: ['number', 'string', 'null'], description: 'a length like "0.5in", "1.27cm", "12pt" (bare numbers are points), or null to clear' },
            firstLineIndent: {
              type: ['number', 'string', 'null'],
              description: 'first-line indent, negative = hanging indent, a length like "0.5in", "1.27cm", "12pt" (bare numbers are points), or null to clear',
            },
            keepNext: { type: 'boolean', description: 'keep with next paragraph' },
            keepLines: { type: 'boolean', description: 'keep lines together' },
            pageBreakBefore: { type: 'boolean' },
            outlineLevel: {
              type: ['integer', 'null'],
              description:
                '1-9: the style becomes a heading of that level in the navigation pane / TOC',
            },
            tabs: {
              type: ['array', 'null'],
              description:
                'tab stops of the style (replaces its w:tabs; [] or null removes them): [{ pos: twips or "6.5in", align?: left|center|right|decimal|bar, leader?: none|dot|hyphen|underscore|middleDot, clear?: true }]',
              items: { type: 'object' },
            },
          },
        },
        run: {
          type: 'object',
          description: 'text formatting (all style types)',
          properties: {
            bold: { type: 'boolean' },
            italic: { type: 'boolean' },
            underline: { type: 'boolean' },
            strike: { type: 'boolean' },
            caps: { type: 'boolean' },
            smallCaps: { type: 'boolean' },
            color: { type: ['string', 'null'], description: '"#RRGGBB" or null to clear' },
            highlight: {
              type: ['string', 'null'],
              description: 'highlight color name (yellow, green, cyan, magenta, blue, red, ...) or null',
            },
            fontSize: { type: ['number', 'null'], description: 'points' },
            fontFamily: { type: ['string', 'null'], description: 'Latin font face' },
            eastAsiaFontFamily: { type: ['string', 'null'], description: 'CJK font face' },
          },
        },
      },
      required: ['styleId'],
    },
  },
  {
    name: 'set_watermark',
    description:
      'Set, restyle or remove the page watermark: a gray text like DRAFT or CONFIDENTIAL, or a washed-out picture (a logo), drawn behind the body on every page (written into the page header, where Word shows it in Design > Watermark). Give text or image, not both; text null or image null removes whichever watermark the document has.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: ['string', 'null'], description: 'watermark text; null removes the watermark' },
        fontFamily: { type: 'string', description: 'font face (default the document theme face)' },
        color: { type: 'string', description: '"#RRGGBB" (default silver)' },
        opacity: { type: 'number', description: '0-1 (default 0.5)' },
        diagonal: { type: 'boolean', description: 'diagonal (default) or horizontal layout' },
        bold: { type: 'boolean' },
        italic: { type: 'boolean' },
        image: {
          type: ['string', 'null'],
          description:
            'picture watermark: http(s) or data: URL of a png/jpg/gif, centered behind the body; null removes the watermark',
        },
        scale: {
          type: 'number',
          description:
            'picture size as a percent of its natural size (default: fit the page inside the margins)',
        },
        washout: {
          type: 'boolean',
          description: "fade the picture like Word's washout (default true)",
        },
      },
    },
  },
]
