<script setup lang="ts">
// Easy-to-read operation guide for Smart Timetable, opened from the header button on the 智能排课 page.
</script>

<template>
  <article class="tt-guide">
    <section class="tt-guide-sec">
      <h3>一、排课前准备（1 分钟）</h3>
      <ol>
        <li>先确认本校在职教师都已在 <strong>「人事档案」</strong> 中建好档（这样选老师、粘贴姓名才能自动匹配）。</li>
        <li>进入 <strong>「智能排课」</strong>，确认顶部选的是当前学期。</li>
      </ol>
    </section>

    <section class="tt-guide-sec tt-guide-tip">
      <h3>全校一起排，还是分年级排？</h3>
      <p><strong>建议全校所有年级放在一起排。</strong>中小学很多老师（尤其是音体美、英语、科学、道法及小规模学校的语数老师）跨年级任课，全校一起排才能自动避免跨年级撞课、统筹操场和专用教室。录入任课时页面本身就是按年级分组填写的，清晰不乱；只有完全不交叉的独立校区/学段才需要分开。</p>
    </section>

    <section class="tt-guide-sec">
      <h3>二、新学期首次排课：跟着 5 步向导走一遍</h3>
      <p class="tt-guide-note">每学期首次排课会自动进入向导，按顺序填完即可生成第一版课表；生成后进入工作台随时微调，无需再重走向导。</p>
      <ol>
        <li><strong>第 1 步 · 设作息</strong>：设置每周上几天课、上午和下午各几节；早读、大课间、眼保健操等不排正课的节次设为非排课节。</li>
        <li><strong>第 2 步 · 设班级与周课时</strong>：填各年级班级数与各学科周课时。新学期默认留空，<strong>填了课时的学科才会排，不填的不排</strong>。</li>
        <li>
          <strong>第 3 步 · 填任课分配总表（支持从 Excel 直接粘贴）</strong>：
          <ul>
            <li>按年级分组的“班级 × 学科”二维表，点格子即可选老师。</li>
            <li>支持直接从 Excel / WPS 复制一排或一整块姓名，点中起始格按 <code>Ctrl + V</code> 粘贴（<code>Delete</code> 清空）。</li>
            <li>粘贴后自动核对：<span class="pill-warn">黄色</span> = 本校重名，点一下选对人；<span class="pill-err">红色</span> = 档案中查无此人，核对错别字或先去人事档案补录。</li>
            <li>右侧实时统计每位教师的周总课时，点老师名字可高亮其全部任课格。</li>
          </ul>
        </li>
        <li><strong>第 4 步 · 选常用基本规则</strong>：勾选学校常见要求（如主科尽量上午、同班同天尽量不连上两节同科等）；个别老师的请假、禁排、合班规则生成后再微调即可。</li>
        <li><strong>第 5 步 · 确认并一键生成</strong>：核对总课时无误后点击生成，系统自动算出第一版课表。</li>
      </ol>
    </section>

    <section class="tt-guide-sec">
      <h3>三、日常微调与调课（工作台 4 个标签）</h3>
      <ol>
        <li>
          <strong>1. 作息与教学任务</strong>：学期中途换老师、增减课时、或从上学期一键拉取任课（支持顺延升年级）。
          <br><span class="tt-guide-note">贴心提示：只把某个班的任课老师换人时，保存后系统会自动同步替换已有课表里的老师，不打乱原节次。</span>
        </li>
        <li>
          <strong>2. 排课规则设置</strong>：点击时间格循环切换：常规 → 优选（绿）→ 尽量不排（黄）→ 禁排（红）→ 必排（蓝）；还可设置连堂课、合班课、场地同时上课上限。
        </li>
        <li>
          <strong>3. 一键排课与红黄绿拖拽微调</strong>：
          <ul>
            <li>选中一节课，其他格子会自动亮灯提示：
              <span class="pill-ok">绿色：0 冲突安全互换</span>
              <span class="pill-warn">黄色：略违背偏好（可换）</span>
              <span class="pill-err">红色：撞课或硬禁排（悬浮看原因）</span>
            </li>
            <li>对满意的节次点 <strong>锁定</strong>，勾选“重排时保留已锁定的课程位置”即可防止重排冲掉。</li>
            <li>改完任课或作息若有冲突，顶部常驻 <strong>冲突提示条</strong> 可点一下直跳调课，或点 <strong>「按新设置重排」</strong> 先出草稿对比，满意再覆盖。</li>
          </ul>
        </li>
        <li>
          <strong>4. 课表总览、发布与打印导出</strong>：
          <ul>
            <li>点击 <strong>发布为生效课表</strong> 后，系统会自动同步生成本学期全校 <strong>「任课情况」</strong>，且教师扫学校自助二维码即可查看本人个人课表。</li>
            <li>支持一键导出 3 种 Excel：<strong>班级课表</strong>、<strong>教师课表</strong>、<strong>全校总表</strong>，直接打印张贴。</li>
          </ul>
        </li>
      </ol>
    </section>

    <section class="tt-guide-sec">
      <h3>四、常见问题</h3>
      <dl class="tt-faq">
        <dt>不想用智能排课，只想登记任课可以吗？</dt>
        <dd>可以。只要不发布智能排课，直接在 <strong>「人事档案 → 任课情况」</strong> 用 Excel 导入或让老师扫码自助填报即可。</dd>
        <dt>排好课后，某位老师调出或退休了怎么办？</dt>
        <dd>先在人事档案将该老师状态设为“调出/退休”，再回排课里换上新老师或清空即可，不会卡死课表。</dd>
        <dt>怕重排把调好的课表弄乱怎么办？</dt>
        <dd>先把满意的节次点 <strong>锁定</strong>，再点 <strong>「按新设置重排」</strong>；系统会先生成未发布草稿，看满意了再发布生效。</dd>
      </dl>
    </section>
  </article>
</template>

<style scoped>
.tt-guide {
  display: grid;
  gap: 1rem;
  font-size: 0.94rem;
  line-height: 1.65;
  color: var(--ui-text-1, #1f2937);
}
.tt-guide-sec {
  padding: 0.85rem 1rem;
  border: 1px solid var(--ui-border, #e5e7eb);
  border-radius: 8px;
  background: #fff;
}
.tt-guide-tip {
  background: #eff6ff;
  border-color: #bfdbfe;
}
.tt-guide h3 {
  margin: 0 0 0.5rem;
  font-size: 1rem;
  color: #111827;
}
.tt-guide p {
  margin: 0 0 0.4rem;
}
.tt-guide p:last-child {
  margin-bottom: 0;
}
.tt-guide ol,
.tt-guide ul {
  margin: 0.25rem 0 0;
  padding-left: 1.25rem;
  display: grid;
  gap: 0.4rem;
}
.tt-guide ul {
  margin-top: 0.35rem;
}
.tt-guide code {
  padding: 0.08rem 0.35rem;
  border-radius: 4px;
  background: #f3f4f6;
  border: 1px solid #e5e7eb;
  font-size: 0.85em;
}
.tt-guide-note {
  font-size: 0.86rem;
  color: var(--ui-text-2, #4b5563);
}
.pill-ok,
.pill-warn,
.pill-err {
  display: inline-block;
  padding: 0.05rem 0.45rem;
  border-radius: 4px;
  font-size: 0.84rem;
  margin-right: 0.35rem;
}
.pill-ok { background: #dcfce7; color: #166534; }
.pill-warn { background: #fef9c3; color: #854d0e; }
.pill-err { background: #fee2e2; color: #991b1b; }
.tt-faq {
  margin: 0;
  display: grid;
  gap: 0.45rem;
}
.tt-faq dt {
  font-weight: 600;
  color: #111827;
}
.tt-faq dd {
  margin: 0 0 0.35rem;
  color: var(--ui-text-2, #374151);
}
</style>
