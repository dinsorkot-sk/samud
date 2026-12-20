# แผนพัฒนาระบบ Report Designer ให้เทียบเคียง Crystal Reports / DevExpress

เอกสารนี้สรุปสถานะปัจจุบันของระบบรายงานใน Nexa ERP ช่องว่าง (Gap) เมื่อเทียบกับ Crystal Reports และ DevExpress Reporting พร้อมแผนพัฒนาแบบเป็นเฟส (Phased Roadmap)

---

## 1. สถานะปัจจุบัน (Current State)

หลังแยกหน้าตารางรายการรายงานกับหน้า Editor แล้ว โครงสร้างปัจจุบันเป็นดังนี้:

- **หน้า List (ตาราง):** [index.vue](file:///d:/project/nexa/apps/web/app/pages/studio/reports/index.vue) — ค้นหา, แสดงตาราง, badge `Visual` / `HTML`, แปลงรายงาน legacy ทั้งหมด, ลบรายงาน
- **หน้า Editor (Design / Preview / HTML):** [[id].vue](file:///d:/project/nexa/apps/web/app/pages/studio/reports/[id].vue) — รองรับ `/studio/reports/new` และ `/studio/reports/<id>?mode=design|preview|html` พร้อมเตือนเมื่อมีข้อมูลยังไม่บันทึก (`isDirty` + `onBeforeRouteLeave`)
- **Composable กลาง:** [useReportEditor.ts](file:///d:/project/nexa/apps/web/app/composables/useReportEditor.ts) — จัดการ state, โหลด model fields / sample records, save, preview, test PDF และ fallback กรณี API ยังไม่มี `design_json`
- **Visual Designer:** [ReportBandedDesigner.vue](file:///d:/project/nexa/apps/web/apps/web/app/components/studio/ReportBandedDesigner.vue) และ [reportDesigner.ts](file:///d:/project/nexa/apps/web/app/utils/reportDesigner.ts)
  - Bands: `page_header`, `report_header`, `group_header`, `detail`, `group_footer`, `report_footer`, `page_footer`
  - Elements: `label`, `field`, `summary`, `table`, `line`, `box`, `page_info`, `image`, `qrcode`
  - Formats: `none`, `date`, `datetime`, `currency_thb`, `bahttext`
  - Presets ไทย: `tax_invoice_th`, `quotation_th`, `receipt_th`
- **การเรนเดอร์ PDF:** ฝั่ง client compile `design_json` เป็น HTML (`body_html`, `header_html`, `footer_html`) แล้วบันทึก; ฝั่ง API ใช้ Playwright Chromium ใน [report-pdf.service.ts](file:///d:/project/nexa/apps/api/src/engine/report-pdf.service.ts) พร้อมฟอนต์ Sarabun และ CSP ปิดการเรียกภายนอก ส่วน engine อยู่ที่ [service.ts](file:///d:/project/nexa/packages/engine/src/report/service.ts)

---

## 2. ช่องว่างเทียบกับ Crystal Reports / DevExpress

| ด้าน | ปัจจุบัน | Crystal / DevExpress |
| --- | --- | --- |
| **Data & Expression** | ผูก 1 model, ดึง field พื้นฐาน, ไม่มี parameter ตอนรัน, ไม่มี calculated field | Dataset / query + filter + sort, runtime parameters, expression language ปลอดภัย, sub-report / master-detail |
| **Layout Engine** | Compile `design_json` → HTML ที่ client เท่านั้น | Server-side layout engine เดียวกัน (Preview == PDF), grouping หลายชั้นจริง, running totals, page break / keep-together / can-grow, suppress-if, conditional formatting, watermark |
| **Designer UX** | Ribbon, band selection, property grid, explorer, undo พื้นฐาน | Snap/grid/rulers, multi-select + align/distribute, copy/paste, field explorer drag-drop, zoom, report-tree outline เต็มรูปแบบ |
| **Viewer & Export** | Preview เป็น iframe ในหน้า editor + ดาวน์โหลด PDF | หน้า Viewer แยก (paging, zoom, search, print), parameters panel, export PDF/XLSX/CSV/DOCX, drill-down |
| **Platform** | Thai presets + manual PDF download | Chart/crosstab, barcode, versioning, permission ต่อรายงาน, schedule + ส่งอีเมลอัตโนมัติ |

---

## 3. แผนพัฒนาเป็นเฟส (Roadmap)

### Phase 1: Data & Expressions
- **Data Source / Dataset:** กำหนด model + domain filter + sort + related fields ผ่าน `comodel`
- **Parameters:** นิยามพารามิเตอร์ (date range, partner, status ฯลฯ) และถามค่าตอนเปิดรายงาน
- **Calculated Fields / Expression Language:** ตัวประเมินนิพจน์แบบปลอดภัย (AST / allowlist ห้ามใช้ `eval`) เช่น เงื่อนไข, คำนวณภาษี, รวมข้อความ
- **Sub-reports / Master-Detail:** ฝังตารางลูกหรือรายงานย่อยที่มีความสัมพันธ์กับ record หลัก

**เกณฑ์ผ่าน (Acceptance Criteria):**
- รายงานหนึ่งสามารถรับ parameter อย่างน้อย 2 ประเภท (เช่น ช่วงวันที่และ dropdown) และกรองข้อมูลจริงได้
- Calculated field ใช้ได้ทั้งใน Preview และ PDF โดยไม่มี `eval`

### Phase 2: Server-Side Layout Engine *(แนะนำให้เริ่มก่อน)*
- **ย้าย `compileReportDesign` ไป shared package** (เช่น `packages/engine`) เพื่อให้ Preview และ PDF ใช้โค้ดเรนเดอร์เดียวกันจาก `design_json`
- **Multi-level Grouping & Sorting:** จัดกลุ่มได้หลายชั้นตาม field ที่เลือก พร้อม header/footer ต่อกลุ่ม
- **Running Totals & Summaries:** `sum`, `count`, `avg`, `min`, `max` แยกระดับ group / page / report
- **Pagination Controls:** `page_break`, `keep_together`, `can_grow` / `can_shrink`, `page X of Y` จริง
- **Visibility & Styling Conditions:** `suppress_if`, conditional formatting (สี/ตัวหนา/ซ่อน), watermark

**เกณฑ์ผ่าน (Acceptance Criteria):**
- ผล Preview HTML กับไฟล์ PDF ที่สร้างจาก `design_json` เดียวกันมีโครงสร้างและตัวเลขตรงกัน
- รายงานหลายหน้าที่มี group 2 ชั้นแสดงยอดรวมย่อยและยอดรวมสุทธิถูกต้อง

### Phase 3: Designer UX
- Snap-to-grid, rulers (mm), smart guides
- Multi-select, align / distribute / match size
- Undo/redo ครบทุก action และ copy/paste elements
- Field Explorer แบบ drag-and-drop ลง band
- Zoom (50%–200%) และ Report Tree outline สำหรับเลือก element ที่ซ้อนกัน

**เกณฑ์ผ่าน (Acceptance Criteria):**
- ผู้ใช้สามารถลาก field จาก explorer ลง band, จัดแนวหลาย element พร้อมกัน, undo/redo และ zoom ได้โดยข้อมูลใน `design_json` ไม่เพี้ยน

### Phase 4: Dedicated Viewer & Export
- แยกหน้า Viewer ออกมา (paging, zoom, search, print)
- Parameters panel ด้านข้างที่ re-render ได้ทันทีเมื่อเปลี่ยนค่า
- Export เพิ่มเติม: **Excel (XLSX)**, **CSV**, **Word (DOCX)** นอกเหนือจาก PDF
- Drill-down จากยอดสรุปในรายงานไปยังหน้ารายการต้นทาง

**เกณฑ์ผ่าน (Acceptance Criteria):**
- เปิดรายงานจากเมนูหรือฟอร์มเอกสารแล้วส่งออกได้ทั้ง PDF, XLSX และ CSV พร้อมข้อมูลภาษาไทยถูกต้อง

### Phase 5: Platform & Enterprise Features
- Elements เพิ่มเติม: **Chart**, **Crosstab / Pivot**, **Barcode** (Code128, EAN13 ฯลฯ)
- **Versioning:** เก็บประวัติเวอร์ชัน template และ rollback ได้
- **Permissions:** กำหนดสิทธิ์ดู/พิมพ์/แก้ไขต่อรายงาน
- **Scheduling & Email:** ตั้งเวลาสร้างรายงานและส่งทางอีเมลโดยต่อยอดจาก mail engine ที่มีอยู่
- **Template Gallery:** ขยายจาก Thai presets (`tax_invoice_th`, `quotation_th`, `receipt_th`) เป็นคลังเทมเพลตมาตรฐาน

**เกณฑ์ผ่าน (Acceptance Criteria):**
- ตั้งเวลาส่งรายงาน PDF รายวัน/รายเดือนเข้าอีเมลได้ และมีสิทธิ์ควบคุมการเข้าถึงระดับรายงาน

---

## 4. ขั้นตอนถัดไปที่แนะนำ

เริ่มจาก **Phase 2 (Shared Server-Side Renderer)** เป็นอันดับแรก เพราะจะลดความคลาดเคลื่อนระหว่าง Preview กับ PDF และเป็นฐานที่จำเป็นสำหรับ grouping, running totals, pagination และ export รูปแบบอื่นในเฟสถัดไป
