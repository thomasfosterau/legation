rootProject.name = "compose-todo"

pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
        google()
    }
}

dependencyResolutionManagement {
    repositories {
        mavenCentral()
        google()
    }
    versionCatalogs {
        create("libs") { from(files("../../packages/kotlin/gradle/libs.versions.toml")) }
    }
}

// The Kotlin client, built from source.
includeBuild("../../packages/kotlin")
