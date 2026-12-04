<script setup lang="ts">
import PressBoard from '../components/press/PressBoard.vue'
import SectionHead from '../components/SectionHead.vue'
</script>

<template>
  <main>
    <SectionHead title="锁版页面 · 印次登记" hint="节目卡分两班印正反面：每批开印前定好正反面已签发锁版单，按纸号登记印次，系统按份号裁决成品与报废。" />
    <PressBoard />
  </main>
</template>
