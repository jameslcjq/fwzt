import { createPinia } from 'pinia'
import { createApp } from 'vue'
import 'element-plus/es/components/input/style/css'
import 'element-plus/es/components/button/style/css'
import 'element-plus/es/components/autocomplete/style/css'
import 'element-plus/es/components/select/style/css'
import 'element-plus/es/components/option/style/css'
import 'element-plus/es/components/popper/style/css'
import './theme/tokens.css'
import './theme/components.css'
import App from './App.vue'
import BureauPublicForm from './BureauPublicForm.vue'
import FundFill from './FundFill.vue'
import HrSelfService from './HrSelfService.vue'
import TravelPublicForm from './TravelPublicForm.vue'

const formPath = /^\/form\/([^/]+)\/?$/i.exec(window.location.pathname)
if (/^\/travel\/register\/?$/i.test(window.location.pathname)) createApp(TravelPublicForm).mount('#app')
else if (/^\/hr\/self\/?$/i.test(window.location.pathname)) createApp(HrSelfService).mount('#app')
else if (/^\/fund\/fill\/?$/i.test(window.location.pathname)) createApp(FundFill).mount('#app')
else if (formPath) createApp(BureauPublicForm, { schoolCode: decodeURIComponent(formPath[1]) }).mount('#app')
else createApp(App).use(createPinia()).mount('#app')
