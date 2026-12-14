import type { SVGProps } from 'react'

type Props = SVGProps<SVGSVGElement>

function Svg({ children, ...props }: Props) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  )
}

export const ChevronLeft = (props: Props) => (
  <Svg {...props}>
    <path d="m15 18-6-6 6-6" />
  </Svg>
)

export const ChevronRight = (props: Props) => (
  <Svg {...props}>
    <path d="m9 18 6-6-6-6" />
  </Svg>
)

export const ZoomInIcon = (props: Props) => (
  <Svg {...props}>
    <circle cx="11" cy="11" r="7" />
    <path d="m21 21-4.3-4.3M11 8v6M8 11h6" />
  </Svg>
)

export const ZoomOutIcon = (props: Props) => (
  <Svg {...props}>
    <circle cx="11" cy="11" r="7" />
    <path d="m21 21-4.3-4.3M8 11h6" />
  </Svg>
)

export const FitWidthIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M4 5v14M20 5v14M8 12h8M8 12l2-2M8 12l2 2M16 12l-2-2M16 12l-2 2" />
  </Svg>
)

export const FitPageIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="5" y="3" width="14" height="18" rx="1" />
    <path d="M9 8h6M9 12h6M9 16h4" />
  </Svg>
)

export const RotateIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M21 12a9 9 0 1 1-3-6.7" />
    <path d="M21 3v6h-6" />
  </Svg>
)

export const ThumbsIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="3" y="3" width="7" height="7" rx="1" />
    <rect x="14" y="3" width="7" height="7" rx="1" />
    <rect x="3" y="14" width="7" height="7" rx="1" />
    <rect x="14" y="14" width="7" height="7" rx="1" />
  </Svg>
)

export const OutlineIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
  </Svg>
)

export const SearchIcon = (props: Props) => (
  <Svg {...props}>
    <circle cx="11" cy="11" r="7" />
    <path d="m21 21-4.3-4.3" />
  </Svg>
)

export const PrinterIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
    <rect x="6" y="14" width="12" height="8" rx="1" />
  </Svg>
)

export const DownloadIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />
  </Svg>
)

export const CopyTextIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </Svg>
)

export const TextFileIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
    <path d="M14 2v6h6M8 13h8M8 17h6" />
  </Svg>
)

export const MarkdownFileIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
    <path d="M14 2v6h6" />
    <path d="M8 17v-4l1.5 2L11 13v4M15 13v4M15 17l-1.5-1.5M15 17l1.5-1.5" />
  </Svg>
)

export const EyeIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
    <circle cx="12" cy="12" r="3" />
  </Svg>
)

export const CloseIcon = (props: Props) => (
  <Svg {...props}>
    <path d="m18 6-12 12M6 6l12 12" />
  </Svg>
)

export const SpreadIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="2.5" y="4" width="8" height="16" rx="1" />
    <rect x="13.5" y="4" width="8" height="16" rx="1" />
  </Svg>
)

export const SinglePageIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="6" y="3" width="12" height="18" rx="1" />
  </Svg>
)

export const MoonIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
  </Svg>
)

export const HandIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11" />
    <path d="M11 11V4.5a1.5 1.5 0 0 1 3 0V11" />
    <path d="M14 11V6.5a1.5 1.5 0 0 1 3 0V13" />
    <path d="M8 12.5 6.6 11a1.6 1.6 0 0 0-2.3 2.2l3.2 4.3A5.5 5.5 0 0 0 11.9 20h1.6a4.5 4.5 0 0 0 4.5-4.5V13" />
  </Svg>
)

// ── 编辑工具（本地重写的图标，不引上游 icon 组件） ────────────────

export const EditIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M4 20h4l10-10a2.8 2.8 0 1 0-4-4L4 16v4Z" />
    <path d="m13.5 6.5 4 4" />
  </Svg>
)

export const SelectIcon = (props: Props) => (
  <Svg {...props}>
    <path d="m5 3 14 8-6 1.5L10 19 5 3Z" />
  </Svg>
)

export const HighlighterIcon = (props: Props) => (
  <Svg {...props}>
    <path d="m4 15 6 5 8-8-6-6-8 8v1Z" />
    <path d="M3 21h8" />
  </Svg>
)

export const UnderlineIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M7 4v7a5 5 0 0 0 10 0V4M4 21h16" />
  </Svg>
)

export const StrikeIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M4 12h16" />
    <path d="M8 6a4 4 0 0 1 8 0M8 18a4 4 0 0 0 8 0" />
  </Svg>
)

export const SquigglyIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M3 12c1.5-3 3-3 4.5 0s3 3 4.5 0 3-3 4.5 0 3 3 4.5 0" />
    <path d="M4 6h16" />
  </Svg>
)

export const InkIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M3 17c3 0 3-6 6-6s3 6 6 6 3-4 6-4" />
    <path d="M6 21h12" />
  </Svg>
)

export const RectIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="4" y="5" width="16" height="14" rx="1" />
  </Svg>
)

export const EllipseIcon = (props: Props) => (
  <Svg {...props}>
    <ellipse cx="12" cy="12" rx="8" ry="6" />
  </Svg>
)

export const ArrowIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M5 19 19 5M11 5h8v8" />
  </Svg>
)

export const WhiteoutIcon = (props: Props) => (
  <Svg {...props}>
    <path d="m5 14 6-6 6 6-6 6H8l-3-3a2 2 0 0 1 0-3Z" />
    <path d="m14 8 5-5 3 3-5 5" />
  </Svg>
)

export const RedactIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="3" y="5" width="18" height="14" rx="1" />
    <path d="M3 12h18" />
  </Svg>
)

export const NoteIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M4 4h16v11l-5 5H4V4Z" />
    <path d="M15 20v-5h5M8 9h8M8 13h5" />
  </Svg>
)

export const TextToolIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M5 5h14M12 5v14M9 19h6" />
  </Svg>
)

export const StampIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M5 21h14M6 17h12v-2a3 3 0 0 0-3-3h-1l1-5a2 2 0 0 0-2-2.5A2 2 0 0 0 9 7l-1 5H7a3 3 0 0 0-3 3v2Z" />
  </Svg>
)

export const SignatureIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M3 17c3 0 3-8 6-8s2 8 5 8 2-5 4-5 2 3 3 3" />
    <path d="M3 21h18" />
  </Svg>
)

export const ImageIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="3" y="4" width="18" height="16" rx="1" />
    <circle cx="8.5" cy="9" r="1.5" />
    <path d="m4 18 5-5 3 3 3-4 5 6" />
  </Svg>
)

export const FormIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="3" y="4" width="18" height="16" rx="1" />
    <path d="M7 9h7M7 13h10M7 17h6" />
  </Svg>
)

export const MeasureIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M3 15 15 3l6 6L9 21l-6-6Z" />
    <path d="m7 13 2 2M10 10l2 2M13 7l2 2" />
  </Svg>
)

export const UndoIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M8 5 3 10l5 5" />
    <path d="M3 10h10a6 6 0 0 1 0 12h-2" />
  </Svg>
)

export const RedoIcon = (props: Props) => (
  <Svg {...props}>
    <path d="m16 5 5 5-5 5" />
    <path d="M21 10H11a6 6 0 0 0 0 12h2" />
  </Svg>
)

export const TrashIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" />
  </Svg>
)

export const CommentsIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M21 12a7 7 0 0 1-7 7H8l-5 3 1.5-5A7 7 0 0 1 11 5h3a7 7 0 0 1 7 7Z" />
    <path d="M8 11h8M8 14h5" />
  </Svg>
)

export const LayersIcon = (props: Props) => (
  <Svg {...props}>
    <path d="m12 3 9 5-9 5-9-5 9-5Z" />
    <path d="m3 13 9 5 9-5M3 18l9 5 9-5" />
  </Svg>
)

export const PropertiesIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" />
    <circle cx="16" cy="6" r="2" />
    <circle cx="10" cy="12" r="2" />
    <circle cx="18" cy="18" r="2" />
  </Svg>
)

export const BatesIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M5 8h14M5 12h14M5 16h14" />
    <path d="M9 4v16M15 4v16" />
  </Svg>
)

export const CheckIcon = (props: Props) => (
  <Svg {...props}>
    <path d="m5 12 4 4 10-10" />
  </Svg>
)

export const AttachIcon = (props: Props) => (
  <Svg {...props}>
    <path d="m21 11.5-8.8 8.8a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" />
  </Svg>
)

export const LinkIcon = (props: Props) => (
  <Svg {...props}>
    <path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.2 1.2" />
    <path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.2-1.2" />
  </Svg>
)

export const CompareIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="3" y="4" width="8" height="16" rx="1" />
    <rect x="13" y="4" width="8" height="16" rx="1" />
    <path d="M6 9h2M6 13h2M16 9h2M16 13h2M6 17h2M16 17h2" />
  </Svg>
)

export const ExportImageIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="3" y="4" width="13" height="12" rx="1" />
    <path d="m3 13 3-3 3 3 2-2 5 5" />
    <path d="M19 4v9M16 10l3 3 3-3" />
  </Svg>
)

export const FormDesignIcon = (props: Props) => (
  <Svg {...props}>
    <rect x="3" y="4" width="13" height="16" rx="1" />
    <path d="M6 8h5M6 12h7M6 16h4M19 8v8M15 12h8" />
  </Svg>
)
