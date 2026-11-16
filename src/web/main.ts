import { createPinia } from 'pinia'
import { createApp } from 'vue'
import 'element-plus/es/components/input/style/css'
import 'element-plus/es/components/button/style/css'
import './theme/tokens.css'
import './theme/components.css'
import App from './App.vue'
import BureauPublicForm from './BureauPublicForm.vue'

const formPath = /^\/form\/([^/]+)\/?$/i.exec(window.location.pathname)
if (formPath) createApp(BureauPublicForm, { schoolCode: decodeURIComponent(formPath[1]) }).mount('#app')
else createApp(App).use(createPinia()).mount('#app')
