plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.compose)
    `java-library`
}

kotlin { jvmToolchain(21) }

dependencies {
    api(project(":legation"))
    api(compose.runtime)
}
