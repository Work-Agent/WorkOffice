/**
 * 图片工具专用的补充图标（本地新增，不进 vendor 物化清单：
 * `components/icons.tsx` 由 sync-upstream 从上游物化，改它会让 `--check` 报漂移）。
 */
import type { ReactNode } from 'react'

interface IconProps {
  size?: number
}

function Svg({ size = 24, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  )
}

/** 图片格式 › 校正（亮度/对比度）：半明半暗的圆盘 + 光线 */
export function IconCorrect(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx={12} cy={12} r={4.6} />
      <path d="M 12 3.4 v 2.2 M 12 18.4 v 2.2 M 3.4 12 h 2.2 M 18.4 12 h 2.2" />
      <path d="M 12 7.4 a 4.6 4.6 0 0 1 0 9.2 z" fill="currentColor" stroke="none" />
    </Svg>
  )
}
