# Text readability and backdrop effects / 文字可读性与底纹

Open **Text** above the canvas to adjust typography and readability. On body pages,
font family, weight, size, and line spacing inherit from **Body default** and can be
overridden for this page. **Use body default** clears these typography overrides.
Alignment, color, position, width, and readability can be set per page or synced
selectively to the other body pages. Text can be left-aligned, centered, or
right-aligned. On the cover, select the book title or author to edit each layer
independently. Text settings apply to the current content language.

点击画布上方的「文字」可调整排版和可读性。正文的字体、字重、字号和行距继承「正文默认」，
也可按「本页」单独设置，通过「恢复正文默认」清除本页排版覆盖。对齐方式、配色、位置、文字宽度和可读性
可按页设置，也可选择对应项目同步至其他正文页。文字可左对齐、居中或右对齐。编辑封面时，可分别选择书名或
作者文字层。文字设置适用于当前内容语言。

Choose **AI layout** to request these changes in the shared conversation. For example,
ask for larger, left-aligned captions with more line spacing, or set the body-default
font size and retain existing per-page overrides. The **Image** tool provides reversible
composition and color adjustments for the page artwork. You can also ask for common
image adjustments in the conversation. Requests to redraw the artwork produce an
illustration candidate for review.

点击「AI 排版」可在会话中提出修改要求，例如放大配文、左对齐并增加行距，或修改正文默认字号、保留已有本页覆盖。
「图片」工具提供可还原的构图与色彩调整，也可在会话中要求 AI 代为调整常用图像参数。请求重绘插画时，
生成的候选图由用户审核采用。

Composite treatments independently control outline, halo and backdrop. Choose
**Soft backdrop** under **Readability** for a translucent, softly fading color
behind the whole paragraph. Two blurred fills share a rounded contour, with a
broader, lighter outer fill and a stronger inner fill. Strength, tint and transition
softness are editable. A strength of zero hides the backdrop.

组合效果可分别控制描边、光晕和底纹。在「可读性增强」中选择「渐隐底色」，以两层渐隐色覆盖完整段落，
外层更轻、更宽，内层较浓。可调整强度、底纹色调与过渡柔和度，强度为零时隐藏底纹。

On pages with artwork, choosing the soft backdrop samples the adjusted illustration
around the selected layer's laid-out text and saves a contrasting tint derived from
its local colors. With **Soft backdrop** active, choose **Sample color** next to the
tint control under **Readability** to sample again after changing the composition or
layout. The button is disabled when the artwork or selected text layer is unavailable.
You can also choose a tint manually. If there is no artwork or local sampling is
unavailable, the backdrop uses a light or dark default color suited to the text.
When an AI edit requests a soft backdrop without
specifying a tint, the editor samples the final text layout and adjusted artwork
from that edit and saves the resulting tint in the same undoable change.

已有插画的页面在选择渐隐底色时，会从当前文字层实际排版位置附近的已调整插画取色，保存与文字形成对比的底纹色调。
启用「渐隐底色」后，改变构图或排版时可在「可读性增强」区域的色调旁点击「取景色」重新取色。
当前页没有插画或缺少选中的文字层时，该按钮不可用。也可手工设置色调。待配图页或无法完成局部取色时，
底纹使用适合当前文字明暗的默认色。AI 请求添加渐隐底色但未指定色调时，编辑器会根据该次编辑后的排版和画面取色，
并将结果与其他修改一并保存，可整体撤销。

The project marks the new treatment with `text_effects.wash_style: "soft"`.
Legacy painted washes without this field retain their original rendering from the
saved seed and edge settings, and remain editable in the combined controls.
Choosing **Soft backdrop** switches the selected text layer to the new treatment.

项目以 `text_effects.wash_style: "soft"` 记录渐隐底色。没有此字段的旧版绘画底纹仍按照已保存的种子和边缘设置渲染，
并可在组合设置中调整。选择「渐隐底色」会将当前文字层切换至新效果。

The editor and PDF rendering use the same measured text layout and paint passes.
Web publication `20260908.02` freezes the physical line positions, resolved backdrop
color and ordered paint passes, including clipping, opacity, blur and stroke widths.
Readers reproduce them without resampling the illustration or rerunning text layout.
Older `20260906.02` packages retain their simplified single-color washes.

编辑器和 PDF 使用相同的文字排版几何与底纹绘制数据。网页出版包 `20260908.02` 冻结各行实际位置、
底纹颜色和有序绘制数据，包括裁剪、透明度、模糊半径及描边宽度。阅读器直接还原这些数据，
无需重新取色或排版。旧版 `20260906.02` 包继续按原有单色底纹显示。
